import * as urlLib from 'url';
import { cache } from '../../../cache.js';
import log from '../../../../logging.js';
import * as utils from './utils.js';
import * as libUtils from '../../../utils.js';
import { getFlagsForCachedMeta, getFlagsForFreshPage } from '../../../withCache.js';

export default {

    listed: 'meta',

    provides: [
        '__noCachedMeta',
        '__hasCachedMeta',
        'meta',
        'headers',

        // htmlparser caching stuff.
        'htmlparser',   // Need to provide 'htmlparser', because of mandatory params in second level it will never load itself.
        '__noCachedHtmlparserFallback',
        '__nonHtmlContentData',
        '__statusCode'
    ],

    getData: function(url, __allowHtmlparser, options, whitelistRecord, cb) {

        // Ignore proxy.cache_ttl, if options.cache_ttl === 0 - do not read from cache.
        if (options.refresh || options.cache_ttl === 0) {

            cb(null, {
                __noCachedMeta: true,
                __noCachedHtmlparserFallback: true,
                // `withCache` methods run on the page (lib/withCache.js).
                ...getFlagsForFreshPage(options, url)
            });

        } else {

            var meta_key = utils.getMetaCacheKey(url, whitelistRecord, options);

            function callback(error, data) {

                if (error) {
                    log('   -- Error loading cached meta for: ' + url + '. ' + error);
                }

                function noCacheFound() {
                    cb(null, {
                        __noCachedMeta: true,
                        __noCachedHtmlparserFallback: true,
                        // `withCache` methods run on the page (lib/withCache.js).
                        ...getFlagsForFreshPage(options, url)
                    });
                }

                // `options.skipCachedMeta` - a plugin knows the page will be fetched anyway (e.g. for the main body),
                // so read fresh meta from that fetch, it will also update the cache.
                // Exception: cached non html text (markdown, pdf) stored with `__nonHtmlContentResponse: true` -
                // it is not refetched with the page, so keep using it.
                if (options.skipCachedMeta && data?.htmlparser?.__nonHtmlContentResponse !== true) {
                    return noCacheFound();
                }

                if (!error && data) {

                    // The record as read: rewritten with new `withCache` results (lib/withCache.js).
                    var record = {...data};

                    // `withCache` results are not meta.
                    delete data._sys_cached;

                    if (typeof data._sys_created_at === 'number') {
                        var proxy = libUtils.getMaxCacheTTLOverride(url, options);
                        if (proxy && proxy.cache_ttl) {
                            // Skip check for ttl overriden by config.
                        } else {
                            var ttl = libUtils.getMaxCacheTTL(url, options);
                            var record_age_sec = (new Date().getTime() / 1000) - data._sys_created_at;
                            if (record_age_sec > ttl) {
                                // Ignore cache older then requested ttl.
                                log('   -- Disable using old cache for: ' + url + '. Seconds old: ' + (record_age_sec - ttl));
                                return noCacheFound();
                            }
                        }

                        delete data._sys_created_at;
                    }

                    var headers = data._sys_headers;
                    if (headers) {
                        delete data._sys_headers;
                    } else if (options.getProviderOptions('app.xframe') === 'clear') {
                        log('   -- Disable using old cache without headers with app.xframe=clear for: ' + url);
                        return noCacheFound();
                    }

                    // Possible errors: `redirect` or `responseStatusCode`.
                    // Sometimes meta can contain `meta.error` as usual meta field, so check only specific fields.
                    if ((data.error?.redirect && data.error?.status) || data.error?.responseStatusCode) {

                        if (data.error.redirect) {
                            var redirectUrl = urlLib.resolve(url, data.error.redirect);
                            if (redirectUrl === url) {
                                // Prevent cache self redirect. Some sites changes cookies and stops redirect loop (e.g. https://miro.com/app/live-embed/o9J_lBwNMhI=/?embedAutoplay=true)
                                return noCacheFound();
                            }
                        }

                        // Redirects don't have `responseStatusCode`. Only errors have status.
                        if (data.error.responseStatusCode 
                            && data.error.responseStatusCode !== 200) {
                            options.registerFetchError({
                                source: 'cache',
                                url: url,
                                status_code: data.error.responseStatusCode
                            });
                        }

                        // If data object has error attribute - return as error (e.g. redirect).
                        log(`   -- Using cached htmlparser error for: "${url}"; data=${JSON.stringify(data)}`);
                        cb(data.error);
                    } else if (data.htmlparser) {

                        // Wrong content types don't have `__statusCode`. Only errors have status.
                        if (data.htmlparser.__statusCode 
                            && data.htmlparser.__statusCode !== 200) {
                            options.registerFetchError({
                                source: 'cache',
                                url: url,
                                status_code: data.htmlparser.__statusCode
                            });
                        }

                        log('   -- Using cached htmlparser data for: ' + url);
                        cb(null, data.htmlparser);
                    } else {

                        options.registerFetch({
                            source: 'cache',
                            url: url
                        });
                        
                        log('   -- Using cached meta for: ' + url);
                        cb(null, {
                            meta: data,
                            // Return empty object for old cache without headers.
                            headers: headers || {},
                            __hasCachedMeta: true,
                            // `htmlparser` may still run if some plugin needs the page,
                            // but must not overwrite cached meta with its errors.
                            __noCachedHtmlparserFallback: 'cached_meta',
                            // A cached result or a miss for each `withCache` method (lib/withCache.js).
                            ...getFlagsForCachedMeta(options, url, meta_key, record)
                        });
                    }

                } else {
                    noCacheFound();
                }
            }

            cache.get(meta_key, callback);
        }
    }

};
