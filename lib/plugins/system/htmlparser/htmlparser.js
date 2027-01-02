import * as urlLib from 'url';
import { Parser } from 'htmlparser2';
import { cache } from '../../../cache.js';
import * as utils from '../../../utils.js';
import * as libUtils from '../../../utils.js';
import * as metaUtils from '../meta/utils.js';
import { extendCookiesJar, skipLoggingFetchError } from '../../../fetch.js';
var getUrlFunctional = utils.getUrlFunctional;
import { CollectingHandlerForMutliTarget } from './CollectingHandlerForMutliTarget.js';
import { HtmlHandler } from './HtmlHandler.js';

export default {

    provides: [
        'self',
        'htmlresponse',
        '__nonHtmlContentData',
        '__nonHtmlContentResponse',
        '__statusCode'
    ],

    getData: function(url, whitelistRecord, options, __noCachedHtmlparserFallback, cb) {

        var options2 = {...options, ...{
            followRedirect: !!options.followHTTPRedirect,
            reuseCookies: !!options.followHTTPRedirect,
            allowPrerender: true
        }};

        options.registerFetch({
            source: 'html',
            url: url
        });

        getUrlFunctional(url, options2, {
            onError: function(error) {

                options.registerFetchError({
                    source: 'html',
                    url: url,
                    error: error
                });

                if (error.code === 'ENOTFOUND') {
                    if (!!options.exposeStatusCode) {
                        cb(null, {
                            __statusCode: 404,
                            headers: {}
                        });
                    } else {
                        cb({
                            responseStatusCode: 404
                        });
                    }
                } else {
                    if (!!options.exposeStatusCode && error === 'timeout') {
                        cb(null, {
                            __statusCode: 408,
                            headers: {}
                        });
                    } else if (!!options.exposeStatusCode 
                            && (error.message === 'too_many_redirects' || error === 'too_many_redirects')) {

                        cb(null, {
                            __statusCode: 508, // Hello Instagram, see #503
                            headers: {}
                        });

                    } else {
                        cb({
                            responseError: error
                        });
                    }
                }
            },
            onResponse: function(resp, request_options) {

                function cacheAndRespond(error, data) {

                    // Use proxy.cache_ttl or options.cache_ttl.
                    var ttl = libUtils.getMaxCacheTTL(url, options);

                    if (resp.status >= 400 && ttl > CONFIG.CACHE_ERROR_TTL) {
                        // Decrease ttl for error response codes.
                        ttl = CONFIG.CACHE_ERROR_TTL;
                    }

                    // Meta is cached, page is fetched for other plugins (e.g. `cheerio`):
                    // a temporary error must not overwrite cached meta, a permanent one (e.g. 404) should.
                    // Connection errors (timeouts, resets) do not get here and are never cached.
                    var isTempErrorOverCachedMeta = __noCachedHtmlparserFallback === 'cached_meta'
                        && libUtils.isTempError(resp.status);

                    // Do not store to cache with ttl == 0.
                    // Do not store if options.cache_ttl not specified.
                    if (ttl !== 0 && !isTempErrorOverCachedMeta) {

                        var cachedData;

                        if (error) {
                            cachedData = {
                                error: error
                            };
                        } else {
                            // Store as 'htmlparser' data to know it is not cached 'meta'.
                            cachedData = {
                                htmlparser: data
                            };
                        }

                        var key = metaUtils.getMetaCacheKey(url, whitelistRecord, options);

                        cache.set(key, cachedData, {
                            ttl: ttl,
                            refresh: options.refresh
                        });
                    }

                    if (error) {
                        cb(error);    
                    } else {
                        cb(null, data);
                    }
                }

                const headers = resp.headers;

                // Filter request headers starting with "x-".
                var filtered_request_headers = Object.fromEntries(
                    Object.entries(request_options.headers || {})
                        .filter(([key]) => key.toLowerCase().startsWith('x-'))
                );

                headers.request_headers = filtered_request_headers;

                const abortController = resp.abortController;

                if (resp.status >= 300 && resp.status < 400 && headers.location) {
                    if (options.exposeStatusCode && options.followHTTPRedirect === false) {
                        return cacheAndRespond(null, {
                            __statusCode: resp.status,
                            headers: headers
                        });
                    } else {

                        // Prevent cache self redirect. Some sites changes cookies and stops redirect loop (e.g. https://miro.com/app/live-embed/o9J_lBwNMhI=/?embedAutoplay=true)
                        const redirectUrl = urlLib.resolve(url, headers.location);
                        const preventCache = redirectUrl === url;
                        options.jar = extendCookiesJar(url, options.jar, headers);
                        // TODO: do not cache when has unique cookie???
                        if (options2.maxRedirects && (!options.redirectsHistory || options.redirectsHistory.length === 0)) {
                            options.maxRedirects = options2.maxRedirects; // Maybe set in prepareRequestOptions for a proxy.
                        }
                        return cacheAndRespond({
                            redirect: headers.location,
                            status: resp.status
                        }, null, preventCache);                        
                    }
                }

                if (resp.status !== 200) {

                    options.registerFetchError({
                        source: 'html',
                        url: url,
                        status_code: resp.status
                    });

                    if (!!options.exposeStatusCode) {
                        return cacheAndRespond(null, {
                            __statusCode: resp.status,
                            headers: headers
                        });
                    } else {
                        return cacheAndRespond({
                            responseStatusCode: resp.status
                        });
                    }
                }

                if ('content-type' in headers && !/text\/html|application\/xhtml\+xml/gi.test(headers['content-type'])) {

                    if (options.acceptHeaders?.indexOf 
                        && options.acceptHeaders.indexOf(headers['content-type'].split(';')[0]) > -1) {
                        return cb(null, {
                            __nonHtmlContentResponse: resp
                        });

                    } else {
                        abortController.abort();

                        return cacheAndRespond(null, {
                            __nonHtmlContentData: {
                                type: headers['content-type'],
                                content_length: headers['content-length'],
                                'set-cookie': headers['set-cookie']
                            },
                            headers: headers
                        });
                    }
                }

                var parserOptions = {
                    lowerCaseTags: true,
                    // Fixes decoding html characters like &nbsp; to UTF-8, we have own decoders.
                    decodeEntities: false
                };

                // Init htmlparser handler.
                var handler = new CollectingHandlerForMutliTarget([], parserOptions);
                handler.onNoHandlers = function() {
                    if (!resp.isPaused()) {
                        resp.pause();
                    }
                };
                handler.onFirstHandler = function() {
                    if (resp.isPaused()) {
                        resp.resume();
                    }
                };
                // The handler keeps the chunks, to parse them again for targets added later.
                new Parser(handler, parserOptions);
                handler.headers = headers;
                handler.abortController = abortController;
                handler.h2 = resp.h2;

                var result = {
                    htmlparser: handler
                };

                var htmlHandler;

                if (options.enableHtmlResponse) {
                    // Collect full response text.
                    htmlHandler = new HtmlHandler();
                    // Bind on data, on end.
                    htmlHandler.attach(resp);

                    result.htmlresponse = htmlHandler;
                }

                // Do before resume?
                cb(null, result);
                
                // Proxy data.
                const onData = handler.write.bind(handler);
                const onEnd = handler.end.bind(handler);

                // Handle stream error.
                const onError = function(err) {
                    if (!skipLoggingFetchError(err) && options.handleRuntimeError) {
                        options.handleRuntimeError({
                            url: url,
                            code: err?.code,
                            name: err?.name,
                            message: err?.message
                        });
                    }
                    try { handler.end(); } catch (e) {}
                };

                resp.on('data', onData);
                resp.on('end', onEnd);
                resp.on('error', onError);

                // Called when the request is done. A paused response can stay open a while longer
                // (see HostAbortController in fetch.js): it must not keep the page's chunks and parsers.
                // fetch.js keeps its own 'error' listener on the response.
                handler.release = function() {
                    resp.removeListener('data', onData);
                    resp.removeListener('end', onEnd);
                    resp.removeListener('error', onError);

                    if (htmlHandler) {
                        htmlHandler.detach();
                    }

                    handler.clear();
                };
            }
        });
    }
};
