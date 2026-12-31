// Inline <script> elements of the page, without building a DOM:
// [{ type, id, text, inHead }]. Scripts with `src` are skipped.
// `text` is decoded from the page's charset (as `decode` does). HTML entities in it are left as they
// are: script content is raw text in HTML, and e.g. RSL XML needs its `&amp;` for its own parser.
// `type` is lowercase with `&#x2B;` decoded, e.g. 'application/ld+json'; '' when absent.
// Like cheerio.js, it reads the page to the end (or MAX_CHARS) when a plugin asks for `scripts`.

// Stop reading the page after this many characters.
const MAX_CHARS = 2 * 1024 * 1024;

export default {

    provides: 'self',

    getData: function(htmlparser, decode, cb) {

        const handler = new ScriptsHandler(function(scripts) {

            htmlparser.removeHandler(handler);

            scripts.forEach((script) => {
                script.text = decode(script.text);
            });

            cb(null, {
                scripts: scripts
            });
        });

        htmlparser.addHandler(handler);
    }
};

function normalizeType(type) {
    return (type || '').trim().toLowerCase().replace(/&#x2b;|&#43;/g, '+');
}

function ScriptsHandler(callback) {
    this._callback = callback;
    this._done = false;
    this._chars = 0;
    this._inHead = true;
    this._script = null;
    this._scripts = [];
}

ScriptsHandler.prototype._finish = function() {

    if (this._done) return;
    this._done = true;

    this._callback(this._scripts);
};

ScriptsHandler.prototype.onopentag = function(name, attributes) {

    if (this._done) return;

    this._chars += name.length + 2;

    if (name === 'body') {
        this._inHead = false;
    }

    if (name === 'script' && !attributes.src) {
        this._script = {
            type: normalizeType(attributes.type),
            id: attributes.id || '',
            text: '',
            inHead: this._inHead
        };
    }
};

ScriptsHandler.prototype.ontext = function(text) {

    if (this._done) return;

    this._chars += text.length;

    if (this._script) {
        this._script.text += text;
    }

    if (this._chars > MAX_CHARS) {
        this._finish();
    }
};

ScriptsHandler.prototype.onclosetag = function(name) {

    if (this._done) return;

    if (name === 'head') {
        this._inHead = false;

    } else if (name === 'script' && this._script) {
        this._scripts.push(this._script);
        this._script = null;

    } else if (name === 'html') {
        this._finish();
    }
};

ScriptsHandler.prototype.onend = function() {
    this._finish();
};

ScriptsHandler.prototype.onerror = function() {
    this._finish();
};
