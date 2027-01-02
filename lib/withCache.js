// Page parsing cached with the meta, so a page whose meta is cached isn't fetched again for it.
//
// Which `getData` methods are cached:
// - automatically, a method that takes `scripts`;
// - with `withCache: true` on the plugin, a method that takes `cheerio`, `cheerioSelect` or `readability`, and may
//   take `options`. The plugin's author checks that the result depends only on the page (options
//   read are the same for the URL, nothing is set on `options`: on a cache hit the method doesn't
//   run), and that no other plugin provides the same keys for the same URLs (a cached result
//   arrives earlier than a fresh one, so it could win instead).
// Its other params must be page params too (`url`, `urlMatch`, `meta`, `decode`, `utils`, `cb`)
// or `__` flags, and its result must be plain data. System plugins (lib/plugins/system) aren't cached.
//
// The results are kept in the meta record, as `_sys_cached: { <plugin file name>: data }`.
// An empty result is kept too: it means the method ran and found nothing. Errors aren't kept.
//
// The loader gives such a plugin two methods:
//
// - `getData` (cache miss): its own params, plus `url`, `options` and `__noCached_<name>`.
//   Runs on the page, and its result goes into the meta record.
// - `getCached` (cache hit): its own `__` params, plus `__cached_<name>`.
//   Returns the cached result, so the page params (`scripts`, `cheerio`, `cheerioSelect`) are never requested.
//
// `cachedMeta` sets one of the two flags for each name: `__cached_<name>` when the cached meta
// has the result, `__noCached_<name>` when it doesn't or when the page is fetched fresh.
// A method's own `__` params still decide whether it runs, on a hit too.
//
// The meta record is written once, when the request ends: `meta.js` hands its record over
// instead of writing it, and the results of the methods that ran are added to it.
// On a cache hit, the record is rewritten only when a method ran.

import { cache } from './cache.js';
import log from '../logging.js';
import * as libUtils from './utils.js';

// Inputs that read the page: a `getData` with one of them is cached.
// Inputs that read the page: a `getData` with one of them is cached automatically.
const AUTO_SOURCES = ['scripts'];

// Inputs that read the page, cached with `withCache: true`.
const OPT_IN_SOURCES = ['cheerio', 'cheerioSelect', 'readability'];

// Other inputs that come from the page.
const PAGE_PARAMS = ['url', 'urlMatch', 'meta', 'decode', 'utils', 'cb'];

// Allowed with `withCache: true` only.
const OPT_IN_PARAMS = ['options'];

// Name => plugin id.
const names = {};

export function getNoCachedFlag(name) {
    return '__noCached_' + name;
}

export function getCachedFlag(name) {
    return '__cached_' + name;
}

export function getWithCacheNames() {
    return Object.keys(names);
}

function getParams(func) {
    const match = func.toString().match(/^[^(]*\(([^)]*)\)/);

    if (!match) {
        return [];
    }

    return match[1].split(',').map((p) => p.trim()).filter(Boolean);
}

// Called by the loader. When the plugin's `getData` is cached, wraps it, adds `getCached`,
// and returns the params of both. Otherwise returns nothing.
export function prepareWithCache(id, pluginPath, plugin) {

    if ('withCache' in plugin && plugin.withCache !== true) {
        console.error(`withCache: ${pluginPath} - "withCache" can only be true; ignored`);
    }

    if (typeof plugin.getData !== 'function'
        || /[\\/]lib[\\/]plugins[\\/]system[\\/]/.test(pluginPath)) {
        return;
    }

    const own = getParams(plugin.getData);
    const optIn = plugin.withCache === true;
    const sources = optIn ? [...AUTO_SOURCES, ...OPT_IN_SOURCES] : AUTO_SOURCES;
    const allowed = optIn ? [...sources, ...PAGE_PARAMS, ...OPT_IN_PARAMS] : [...sources, ...PAGE_PARAMS];
    const other = own.filter((p) => !allowed.includes(p) && !p.startsWith('__'));

    if (!own.some((p) => sources.includes(p))) {

        if (optIn) {
            console.error(`withCache: ${pluginPath} - "withCache: true", but getData doesn't read the page; not cached`);
        }

        return;
    }

    if (other.length) {

        if (optIn) {
            console.error(`withCache: ${pluginPath} - "withCache: true", but getData also takes: ${other.join(', ')}; not cached`);
        }

        return;
    }

    if (plugin.getCached) {
        console.error(`withCache: ${pluginPath} - has "getCached"; not cached`);
        return;
    }

    const name = id;

    names[name] = id;

    const noCachedFlag = getNoCachedFlag(name);
    const cachedFlag = getCachedFlag(name);

    const getDataParams = [...new Set([...own.filter((p) => p !== 'cb'), 'url', 'options', noCachedFlag, 'cb'])];
    const getCachedParams = [...own.filter((p) => p.startsWith('__')), cachedFlag];

    const original = plugin.getData;

    plugin.getData = function(...args) {

        const ctx = Object.fromEntries(getDataParams.map((p, i) => [p, args[i]]));

        function done(error, data) {

            if (!error) {
                storeResult(ctx.options, ctx.url, name, data);
            }

            ctx.cb(error, data);
        }

        const call = own.map((p) => p === 'cb' ? done : ctx[p]);

        if (own.includes('cb')) {
            return original.apply(plugin, call);
        }

        let data;

        try {
            data = original.apply(plugin, call);
        } catch (error) {
            return ctx.cb(error);
        }

        done(null, data);
    };

    plugin.getCached = function(...args) {

        const data = args[args.length - 1];

        return { ...data };
    };

    return {
        name,
        noCachedFlag,
        cachedFlag,
        getDataParams,
        getCachedParams
    };
}

// Request state, by page url. Core `run` creates `options._withCache` for each run.
function getState(options, url) {
    return options._withCache && options._withCache[url];
}

function createState(options, url, state) {

    if (!options._withCache) {
        return state;
    }

    options._withCache[url] = state;

    return state;
}

// Plain data only: objects and arrays made of strings, numbers, booleans and null.
function isPlain(value) {

    if (value === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof value)) {
        return true;
    }

    if (Array.isArray(value)) {
        return value.every(isPlain);
    }

    const proto = typeof value === 'object' && Object.getPrototypeOf(value);

    if (proto !== Object.prototype && proto !== null) {
        return false;
    }

    return Object.values(value).every(isPlain);
}

const notPlainLogged = {};

function storeResult(options, url, name, data) {

    const state = options && getState(options, url);

    if (!state) {
        return;
    }

    if (!isPlain(data)) {

        if (!notPlainLogged[name]) {
            notPlainLogged[name] = true;
            log('   -- withCache: not cached, ' + name + ' returns more than plain data');
        }

        return;
    }

    state.results[name] = data || {};
    state.changed = true;
}

// Called by `cachedMeta` when it uses the cached meta. `record` is the record as read.
// Returns the flags for the context: a hit or a miss for each name.
export function getFlagsForCachedMeta(options, url, key, record) {

    if (getState(options, url)) {
        // Flags are set once per page (`cachedMeta` can run twice in the markdown flow).
        return {};
    }

    const results = { ...record._sys_cached };

    createState(options, url, {
        key,
        record,
        results,
        fresh: false,
        changed: false
    });

    const flags = {};

    getWithCacheNames().forEach((name) => {
        if (results[name]) {
            flags[getCachedFlag(name)] = results[name];
        } else {
            flags[getNoCachedFlag(name)] = true;
        }
    });

    return flags;
}

// Called by `cachedMeta` when the page is fetched: every method runs.
export function getFlagsForFreshPage(options, url) {

    if (getState(options, url)) {
        return {};
    }

    createState(options, url, {
        results: {},
        fresh: true,
        changed: false
    });

    const flags = {};

    getWithCacheNames().forEach((name) => {
        flags[getNoCachedFlag(name)] = true;
    });

    return flags;
}

// Called by `meta.js` instead of writing the meta record: written when the request ends.
// Returns false when there is no request state, the caller writes the record then.
export function deferMetaRecord(options, url, key, record, ttl) {

    const state = getState(options, url);

    if (!state || !state.fresh) {
        return false;
    }

    try {
        // A copy: plugins may change the meta before the request ends.
        state.record = JSON.parse(JSON.stringify(record));
    } catch (e) {
        return false;
    }

    state.key = key;
    state.ttl = ttl;

    return true;
}

function getTTL(url, options) {

    let ttl = libUtils.getMaxCacheTTL(url, options);

    if (ttl === 0 && CONFIG.META_TEMP_TTL) {
        ttl = CONFIG.META_TEMP_TTL;
    }

    return ttl;
}

function write(key, record, ttl, options, url) {

    try {
        JSON.stringify(record);
    } catch (e) {
        log('   -- withCache: meta record not saved, not JSON: ' + url + ' ' + e.message);
        return;
    }

    cache.set(key, record, {
        ttl: ttl,
        refresh: options.refresh
    });
}

function withResults(record, results) {

    if (Object.keys(results).length === 0) {
        return record;
    }

    return {
        ...record,
        _sys_cached: results
    };
}

// Called once when the request ends (core `run` callback), with that run's state.
export function writeMetaRecords(states, options) {

    if (!states) {
        return;
    }

    for (const url in states) {

        const state = states[url];

        // Once: the callback of a run that redirected is called by the next run too.
        delete states[url];

        if (state.fresh) {

            // `meta.js` handed over a record: page fetched, meta parsed.
            if (state.record) {
                write(state.key, withResults(state.record, state.results), state.ttl, options, url);

                if (options.refresh) {
                    log('   -- Refreshed meta cache for: ' + url);
                }
            }

        } else if (state.changed) {

            // Cached meta with new results: keep the record's age, so the meta still expires on time.
            const ttl = getTTL(url, options);
            const age = Math.floor(Date.now() / 1000) - (state.record._sys_created_at || 0);
            const remaining = state.record._sys_created_at ? ttl - age : ttl;

            if (remaining > 0) {
                write(state.key, withResults(state.record, state.results), remaining, options, url);
            }
        }
    }
}
