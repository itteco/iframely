// `withCache`: page parsing that is cached with the meta, so a page whose meta is cached
// isn't fetched again for it.
//
//     export default {
//         provides: 'feed_links',
//         withCache: function(url, head) {
//             return { feed_links: ... };
//         }
//     };
//
// The results are kept in the meta record, as `_sys_cached: { <name>: data }`.
// The name is the plugin's `cache_key`, or its only `provides`. An empty result is kept too:
// it means the method ran and found nothing.
//
// The loader gives the plugin two methods instead of `withCache`:
//
// - `getData` (cache miss): the method's own params, plus `url`, `options` and `__noCached_<name>`.
//   Runs on the page, and its result goes into the meta record.
// - `getCached` (cache hit): the method's own `__` params, plus `__cached_<name>`.
//   Returns the cached result, so the page params (`head`, `cheerio`) are never requested.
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

// Inputs that come from the page: the result can be cached with the page's meta.
const PAGE_PARAMS = ['url', 'meta', 'htmlparser', 'head', 'cheerio', 'decode', 'utils', 'cb'];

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

// Called by the loader. Sets the plugin's `getData` and `getCached`,
// returns their params, or nothing when the plugin has no valid `withCache`.
export function prepareWithCache(id, pluginPath, plugin) {

    if (!('withCache' in plugin)) {
        return;
    }

    if (typeof plugin.withCache !== 'function') {
        console.error(`withCache: ${pluginPath} - "withCache" is not a function; ignored`);
        return;
    }

    if (plugin.getData || plugin.getCached) {
        console.error(`withCache: ${pluginPath} - has "getData" or "getCached" too; withCache ignored`);
        return;
    }

    const provides = [].concat(plugin.provides || []);
    const name = plugin.cache_key || (provides.length === 1 && provides[0]);

    if (typeof name !== 'string' || !/^[\w-]+$/.test(name) || name === 'md') {
        console.error(`withCache: ${pluginPath} - needs "cache_key", or one "provides" (letters, digits, "_" and "-", not "md"); withCache ignored`);
        return;
    }

    if (names[name] && names[name] !== id) {
        console.error(`withCache: ${pluginPath} - has the same name "${name}" as ${names[name]}; set "cache_key"; withCache ignored`);
        return;
    }

    const own = getParams(plugin.withCache);
    const other = own.filter((p) => !PAGE_PARAMS.includes(p) && !p.startsWith('__'));

    if (other.length) {
        console.error(`withCache: ${pluginPath} - only page params and "__" flags can be used, not: ${other.join(', ')}; withCache ignored`);
        return;
    }

    names[name] = id;

    const noCachedFlag = getNoCachedFlag(name);
    const cachedFlag = getCachedFlag(name);

    const getDataParams = [...new Set([...own.filter((p) => p !== 'cb'), 'url', 'options', noCachedFlag, 'cb'])];
    const getCachedParams = [...own.filter((p) => p.startsWith('__')), cachedFlag];

    const original = plugin.withCache;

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

function storeResult(options, url, name, data) {

    const state = options && getState(options, url);

    if (state) {
        state.results[name] = data || {};
        state.changed = true;
    }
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
