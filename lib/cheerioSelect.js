// `cheerioSelect`: cheerio of only the elements plugins select, found while the page streams in,
// without a DOM of the whole page.
//
// The loader reads the selectors from the plugins' code: every `cheerioSelect('...')` call with a
// string literal (`collectSelectors`). While the page streams in, a DOM is built for each element that
// matches one of them, and only for those. A match nested in another match of the same selector is
// part of the outer one's DOM. `cheerioSelect(selector)` returns a cheerio selection of the matches,
// in the page's order, and `cheerioSelect(element)` wraps an element, like `cheerio(element)`.
// A selector that isn't a literal in the code isn't kept, and querying it throws.
//
// Selectors: a tag, `#id`, `[attr]` and `[attr="value"]` in one compound, and lists of compounds
// separated by commas: they are matched when an element opens. No combinators, classes or
// pseudo-classes. The matches are detached from the page, so `.parent()`, `.closest()`, `.next()`
// and the like see only the matched elements.
//
// Also kept: the length of the body's text, as `cheerioSelect.bodyTextLength`
// (the same as `cheerio('body').text().trim().length`).
//
// The DOMs are built like in lib/plugins/system/cheerio.js, so attributes, text and HTML are the same
// as there: HTML entities are left as they are, for `decode`.
//
// Why DOMs of the matches, not their HTML: on a sample of 300 pages, with the Data mode plugins'
// selectors, the DOMs of the matches held 0.9x the pages' HTML, against 3.1x for the cheerio DOM,
// at the same speed and with less GC. Keeping their HTML held 0.4x, but parsing it again on each
// query was slower, and the round trip wasn't lossless (`&` and `"` in attributes, MathML).

import fs from 'fs';
import * as cheerio from 'cheerio';
import htmlparser2 from 'htmlparser2';
import CONFIG from '../config.loader.js';
import log from '../logging.js';

const DomHandler = htmlparser2.DomHandler;

// The options of lib/plugins/system/cheerio.js.
const CHEERIO_OPTIONS = {
    _useHtmlParser2: true,
    decodeEntities: false
};

// Attributes whose values are compared ignoring case, as css-select (cheerio) does in HTML.
// https://html.spec.whatwg.org/multipage/semantics-other.html#case-sensitivity-of-selectors
const CASE_INSENSITIVE_ATTRIBUTES = new Set([
    'accept', 'accept-charset', 'align', 'alink', 'axis', 'bgcolor', 'charset', 'checked', 'clear',
    'codetype', 'color', 'compact', 'declare', 'defer', 'dir', 'direction', 'disabled', 'enctype', 'face',
    'frame', 'hreflang', 'http-equiv', 'lang', 'language', 'link', 'media', 'method', 'multiple', 'nohref',
    'noresize', 'noshade', 'nowrap', 'readonly', 'rel', 'rev', 'rules', 'scope', 'scrolling', 'selected',
    'shape', 'target', 'text', 'type', 'valign', 'valuetype', 'vlink'
]);

const WHITESPACE = /\s/;

// Selector => compounds.
const selectors = new Map();

// `cheerioSelect('...')` and `cheerioSelect("...")` in a plugin's code.
const CALL = /\bcheerioSelect\(\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*\)/g;

// A call whose argument starts with a quote or a backtick, to find the ones `CALL` doesn't read.
const QUOTED_CALL = /\bcheerioSelect\(\s*['"`]/g;

// Wraps an element, whichever DOM it's in.
const wrap = cheerio.load('', CHEERIO_OPTIONS, false);

// Called by the loader for each plugin file.
export function collectSelectors(pluginPath) {

    let code;

    try {
        code = fs.readFileSync(pluginPath, 'utf8');
    } catch (e) {
        return;
    }

    if (code.indexOf('cheerioSelect(') === -1) {
        return;
    }

    const found = [];
    const read = new Set();

    for (const match of code.matchAll(CALL)) {

        const selector = match[1] ?? match[2];

        read.add(match.index);

        if (selectors.has(selector)) {
            found.push(selector);
            continue;
        }

        try {
            selectors.set(selector, parseSelector(selector));
            found.push(selector);
        } catch (e) {
            console.error(`${pluginPath}: ${e.message}`);
        }
    }

    if (CONFIG.DEBUG) {

        if (found.length) {
            log(`   -- cheerioSelect selectors in ${pluginPath}:`, found.join(' | '));
        }

        // A template literal, an escaped quote or a concatenation isn't read: it throws "isn't kept" when queried.
        for (const match of code.matchAll(QUOTED_CALL)) {
            if (!read.has(match.index)) {
                const line = code.slice(0, match.index).split('\n').length;
                console.error(`${pluginPath}:${line}: cheerioSelect call not read as a selector: use a plain '...' or "..." string`);
            }
        }
    }
}

// The parser's strings are slices of its input: keeping one would keep the whole chunk it came from.
// The DOMs get copies.
function copyString(string) {
    return (' ' + string).slice(1);
}

function copyAttributes(attribs) {

    const copy = {};

    for (const name in attribs) {
        copy[name] = copyString(attribs[name]);
    }

    return copy;
}

// A parser target (htmlparser) that builds DOMs of the selected elements.
// `callback(error, cheerioSelect)` at the end.
export function CheerioSelectHandler(callback) {
    this._callback = callback;
    this._done = false;
    this._reset();
}

CheerioSelectHandler.prototype._reset = function() {

    // Selector => { elements: [DOM element], inside: in one of its matches }.
    this._kept = new Map();

    for (const selector of selectors.keys()) {
        this._kept.set(selector, { elements: [], inside: false });
    }

    // Open elements: { name, dom, kept }. `dom` is the DOM of an element that is the outer match of
    // the selectors in `kept`.
    this._stack = [];

    // DOMs of the open matches, fed with the events inside them.
    this._doms = [];

    this._bodyDepth = 0;
    this._bodyLength = 0;
    this._bodyLeading = 0;
    this._bodyTrailing = 0;
    this._bodyHasText = false;
};

CheerioSelectHandler.prototype.onreset = function() {
    this._reset();
};

CheerioSelectHandler.prototype._toDoms = function(method, ...args) {

    for (let i = 0; i < this._doms.length; i++) {
        this._doms[i][method](...args);
    }
};

CheerioSelectHandler.prototype.onopentag = function(name, attribs) {

    if (this._done) return;

    const entry = { name, dom: null, kept: null };

    for (const [selector, compounds] of selectors) {

        const kept = this._kept.get(selector);

        if (!kept.inside && compounds.some((compound) => matches(name, attribs, compound))) {
            kept.inside = true;
            entry.kept = entry.kept || [];
            entry.kept.push(kept);
        }
    }

    if (this._doms.length || entry.kept) {

        const copy = copyAttributes(attribs);

        this._toDoms('onopentag', name, copy);

        if (entry.kept) {
            entry.dom = new DomHandler(() => {});
            entry.dom.onopentag(name, copy);
            this._doms.push(entry.dom);
        }
    }

    if (name === 'body') {
        this._bodyDepth++;
    }

    this._stack.push(entry);
};

CheerioSelectHandler.prototype.ontext = function(text) {

    if (this._done) return;

    if (this._doms.length) {
        this._toDoms('ontext', copyString(text));
    }

    if (this._bodyDepth > 0) {
        this._addBodyText(text);
    }
};

CheerioSelectHandler.prototype.onclosetag = function(name, isImplied) {

    if (this._done) return;

    // The parser closes elements in order, the implied ones too.
    const entry = this._stack.pop();

    if (!entry) return;

    if (entry.dom) {
        // This element's DOM is the last one.
        this._doms.pop();
        entry.dom.onclosetag(name, isImplied);
        entry.dom.onend();

        for (const kept of entry.kept) {
            kept.elements.push(entry.dom.dom[0]);
            kept.inside = false;
        }
    }

    this._toDoms('onclosetag', name, isImplied);

    if (entry.name === 'body') {
        this._bodyDepth--;
    }
};

CheerioSelectHandler.prototype.oncomment = function(data) {

    if (this._done) return;

    this._toDoms('oncomment', copyString(data));
};

CheerioSelectHandler.prototype.onprocessinginstruction = function(name, data) {

    if (this._done) return;

    this._toDoms('onprocessinginstruction', name, copyString(data));
};

// The rest of the events matter only for the DOMs.
['oncommentend', 'oncdatastart', 'oncdataend'].forEach((event) => {
    CheerioSelectHandler.prototype[event] = function() {
        if (this._done) return;
        this._toDoms(event);
    };
});

// Counts the body's text as `trim()` would, without keeping it.
CheerioSelectHandler.prototype._addBodyText = function(text) {

    const length = text.length;
    let start = 0;

    if (!this._bodyHasText) {

        while (start < length && WHITESPACE.test(text[start])) {
            start++;
        }

        this._bodyLeading += start;
        this._bodyLength += length;

        if (start === length) {
            return;
        }

        this._bodyHasText = true;
        this._bodyTrailing = 0;
    } else {
        this._bodyLength += length;
    }

    let end = length;

    while (end > start && WHITESPACE.test(text[end - 1])) {
        end--;
    }

    if (end === start) {
        // Whitespace only: it adds to what's at the end.
        this._bodyTrailing += length;
    } else {
        this._bodyTrailing = length - end;
    }
};

CheerioSelectHandler.prototype._finish = function(error) {

    if (this._done) return;

    this._done = true;

    if (error) {
        return this._callback(error);
    }

    const bodyTextLength = this._bodyHasText
        ? this._bodyLength - this._bodyLeading - this._bodyTrailing
        : 0;

    if (CONFIG.DEBUG) {

        const counts = [];

        for (const [selector, { elements }] of this._kept) {
            if (elements.length) {
                counts.push(`${selector}: ${elements.length}`);
            }
        }

        log('   -- cheerioSelect kept', counts.length ? counts.join(' | ') : 'nothing');
    }

    this._callback(null, createQuery(this._kept, bodyTextLength));
};

// Like DomHandler (cheerio.js), the page is read to the end, elements after `</html>` too.
CheerioSelectHandler.prototype.onend = function() {
    this._finish();
};

CheerioSelectHandler.prototype.onerror = function(error) {
    this._finish(error);
};

function createQuery(kept, bodyTextLength) {

    const query = function(selector) {

        if (selector && typeof selector === 'object') {
            return wrap(selector);
        }

        if (!kept.has(selector)) {
            throw new Error(`cheerioSelect: "${selector}" isn't kept. Only selectors written as cheerioSelect('...') in a plugin's code are.`);
        }

        // The matches, as a document, and the selector run on it: nested matches are found too.
        const $ = cheerio.load(kept.get(selector).elements, CHEERIO_OPTIONS, false);

        return $(selector);
    };

    query.bodyTextLength = bodyTextLength;

    return query;
}

function matches(name, attribs, compound) {

    if (compound.tag && name !== compound.tag) {
        return false;
    }

    if (compound.id !== undefined && attribs.id !== compound.id) {
        return false;
    }

    for (const { name: attribute, value } of compound.attributes) {

        if (!Object.hasOwn(attribs, attribute)) {
            return false;
        }

        if (value !== undefined) {

            const actual = attribs[attribute];

            if (CASE_INSENSITIVE_ATTRIBUTES.has(attribute)
                ? actual.toLowerCase() !== value.toLowerCase()
                : actual !== value) {
                return false;
            }
        }
    }

    return true;
}

const TAG = /^[a-z][a-z0-9-]*/i;
const ID = /^#([\w-]+)/;
const ATTRIBUTE = /^\[\s*([\w:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([\w-]+))\s*)?\]/;

// 'a[href][rel], div#root' => [{ tag, id, attributes: [{ name, value }] }].
function parseSelector(selector) {

    const unsupported = (why) => new Error(`cheerioSelect: "${selector}" ${why}`);
    const compounds = [];
    let rest = selector.trim();

    while (true) {

        const compound = { tag: null, id: undefined, attributes: [] };
        let match = rest.match(TAG);

        if (match) {
            compound.tag = match[0].toLowerCase();
            rest = rest.slice(match[0].length).replace(/^\s+(?=,|$)/, '');
        }

        while (rest && rest[0] !== ',') {

            if ((match = rest.match(ID))) {
                compound.id = match[1];

            } else if ((match = rest.match(ATTRIBUTE))) {
                compound.attributes.push({ name: match[1].toLowerCase(), value: match[2] ?? match[3] ?? match[4] });

            } else {
                throw unsupported('is not supported: only a tag, #id, [attr] and [attr="value"], without combinators');
            }

            rest = rest.slice(match[0].length).replace(/^\s+(?=,|$)/, '');
        }

        if (!compound.tag && compound.id === undefined && !compound.attributes.length) {
            throw unsupported('has an empty part');
        }

        compounds.push(compound);

        if (!rest) {
            break;
        }

        // A comma: the next compound.
        rest = rest.slice(1).trim();

        if (!rest) {
            throw unsupported('ends with a comma');
        }
    }

    return compounds;
}
