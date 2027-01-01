import * as events from 'events';
import { fetchStream, fetchStreamKeepAlive, fetchStreamAuthorized, extendCookiesJar, setCookieFromJar } from './fetch.js';
import iconv from 'iconv-lite';
import * as async from 'async';
import imagesize from 'probe-image-size';
import parseIsoDuration from 'parse-iso-duration';
import * as entities from 'entities';
import { cache } from './cache.js';
import * as htmlUtils from './html-utils.js';
import * as cheerio from 'cheerio';
import log from '../logging.js';
import { resolve } from 'url';
import JSON5 from 'json5';

import CONFIG from '../config.loader.js';

function prepareEncodedUri(request_options, attr) {
    var url = request_options[attr];
    if (url && !/%[A-Z0-9]/i.test(url)) {
        request_options[attr] = encodeURI(url);
    }
}

function fixTTL(ttl) {
    if (ttl === 0) {
        return ttl;
    }
    // 'null' converted to 0 - not good fo checking cache_ttl === 0.
    // 'undefined' is big NaN for math.max.
    // -1 is converted to null to not match cache_ttl === 0.
    return ttl || -1;
}

function maxTTL(ttl) {
    if (ttl === -1) {
        // Convert -1 to null, to not match cache_ttl === 0.
        return null;
    }
    return ttl;
}

function getCustomProxyForUri(uri, options) {
    var proxy = CONFIG.PROXY && CONFIG.PROXY.find(p => {
        return p && p.re && p.re.some(item => {
            if (typeof item === 'string') {
                // Plugin id.
                if (CONFIG._plugins && item in CONFIG._plugins) {
                    return CONFIG._plugins[item].re.some(re => uri.match(re));
                } else if (!options || !options.skipPlugins) {
                    console.warn('Invalid PROXY plugin id "' + item + '"');
                }
            } else {
                // Regexp.
                return uri.match(item);
            }
        });
    });
    return proxy;
}

export function getMaxCacheTTLOverride(url, options) {
    var proxy = null;
    if (CONFIG.PROXY || (options && options.proxy)) {
        proxy = (options && options.proxy) || getCustomProxyForUri(url);
    }
    return proxy;
};

export function isTempError(error) {
    if (error === undefined || error === null || error === '') {
        return false;
    }

    if (typeof error === 'string' && /^\d+$/.test(error)) {
        error = parseInt(error, 10);
    }

    // Convert 5xx to 500.
    if (typeof error === 'number' && error > 500 && error <= 599) {
        error = 500;
    }

    const codes = CONFIG.TEMP_ERROR_CODES || [429, 500, 'timeout'];
    return Array.isArray(codes) ? codes.indexOf(error) > -1 : codes[error] !== undefined;
}

export function getMaxCacheTTL(url, options, default_min_ttl) {
    default_min_ttl = default_min_ttl || CONFIG.CACHE_TTL;
    var proxy = getMaxCacheTTLOverride(url, options);
    var result = Math.max(fixTTL(options && options.cache_ttl), fixTTL(proxy && proxy.cache_ttl), fixTTL(default_min_ttl));
    result = maxTTL(result);

    // Use `proxy.max_cache_ttl` if needed.
    // Also used for images ttl.
    if (proxy 
        && proxy.max_cache_ttl 
        && (!result || result > proxy.max_cache_ttl)) {
        result = proxy.max_cache_ttl;
    }

    return result;
};

export function prepareRequestOptions(request_options, options) {
    return new Promise((resolve, reject) => {
        try {
            if (request_options.url && !request_options.uri) {
                request_options.uri = request_options.url;
            }
            var uri = request_options.uri;
            var original_uri = uri;
            delete request_options.url;

            var disable_language = false;
            var request_sig = false;
            var skip_sig = false;

            function setPrerender(prerender_option) {
                if (options?.allowPrerender && CONFIG.PRERENDER_URL) {
                    request_options.uri = CONFIG.PRERENDER_URL + encodeURIComponent(uri);
            
                    // Use string `proxy.prerender` as additional prerender param.
                    if (typeof prerender_option === 'string') {
                        request_options.uri += (request_options.uri.indexOf('?') > -1 ? '&' : '?' ) + `prerender=${prerender_option}`;
                    }

                    if (typeof options?.prerender?.overrideOptions === 'function') {
                        options.prerender.overrideOptions(request_options);
                    }
                }
            }

            // Some calls (like oembed) use basic options without `getDomainOptions`.
            var enable_domain_prerender = options?.getDomainOptions && options.getDomainOptions('robot.prerender') || options?.prerender;
            if (enable_domain_prerender) {
                setPrerender(enable_domain_prerender);
            }

            // Make empty headers by default for all cases.
            request_options.headers = request_options.headers || {};

            // Put forward headers.
            const forward_headers = options?.getProviderOptions && options.getProviderOptions('app.http_forward_headers');
            if (forward_headers && typeof forward_headers === 'object' && !Array.isArray(forward_headers)) {
                for (const [key, value] of Object.entries(forward_headers)) {
                    request_options.headers[key] = value;
                }
            }

            // Lowest priority for `ipv6first/ipv4first` from `providerOptions`.
            if (options?.getProviderOptions) {
                if (options.getProviderOptions('app.ipv6first')) {
                    request_options.ipv6first = true;
                } else if (options.getProviderOptions('app.ipv4first')) {
                    request_options.ipv4first = true;
                }
            }
            
            if (CONFIG.PROXY || options?.proxy) {

                var proxy = options?.proxy || getCustomProxyForUri(uri, options);
                if (proxy) {
                    if (!enable_domain_prerender && proxy.prerender && options?.allowPrerender) {
                        setPrerender(proxy.prerender);

                    } else if (proxy.proxy && CONFIG.PROXY_URL) {
                        request_options.uri = /{url}/.test(CONFIG.PROXY_URL) 
                            ? CONFIG.PROXY_URL.replace(/{url}/, encodeURIComponent(uri))
                            : CONFIG.PROXY_URL + encodeURIComponent(uri);
                    } else if (proxy.proxy_url && /{url}/.test(proxy.proxy_url)) {
                        request_options.uri = proxy.proxy_url.replace(/{url}/, encodeURIComponent(uri));
                    }
                    if (proxy.user_agent) {
                        // Skip signature for custom user agent.
                        skip_sig = true;
                        request_options.headers['User-Agent'] = proxy.user_agent;
                    }
                    if (proxy.headers) {
                        Object.assign(request_options.headers, proxy.headers)
                    }
                    if (proxy.request_options) {
                        Object.assign(request_options, proxy.request_options);
                    }
                    if (proxy.disable_http2) {
                        request_options.disable_http2 = true;
                    }
                    // Middle priority for `ipv6first/ipv4first` from `proxy`.
                    if (proxy.ipv6first) {
                        request_options.ipv6first = true;
                    } else if (proxy.ipv4first) {
                        request_options.ipv4first = true;
                    }
                    if (proxy.disable_language) {
                        disable_language = true;
                    }
                    if (options && proxy.maxredirects && (!options.redirectsHistory || options.redirectsHistory.length === 0)) {
                        options.maxRedirects = proxy.maxredirects;
                    }
                    if (proxy && proxy.timeout > 0) {
                        request_options.timeout = proxy.timeout > 100 ? proxy.timeout : proxy.timeout * 1000;
                    }
                    if (proxy.sig) {
                        request_sig = true;
                    }
                }
            }

            // Highest priority for `ipv6first/ipv4first` from `options`.
            if (options?.ipv6first) {
                request_options.ipv6first = true;
            } else if (options?.ipv4first) {
                request_options.ipv4first = true;
            }

            if (options?.user_agent) {
                // Let `options.user_agent` be prioritized over `proxy.user_agent`.
                request_options.headers['User-Agent'] = options?.user_agent;
            } else if (!request_options.headers['User-Agent']) {
                // ...otherwise use default user agent.
                request_options.headers['User-Agent'] = CONFIG.USER_AGENT;
            }

            // Add user agent extension to default agent if avaliable.
            if (options?.getProviderOptions 
                && (options.getProviderOptions('app.name') || options.getProviderOptions('app.ua_extension'))
                && request_options.headers
                && request_options.headers['User-Agent'] === CONFIG.USER_AGENT) {

                var ext = options.getProviderOptions('app.ua_extension', options.getProviderOptions('app.name'));

                if (ext && /^[a-zA-Z0-9\.\s_-]+$/.test(ext) && ext.length >= 2) {
                    request_options.headers['User-Agent'] += ` ${ext[0].toUpperCase()}${ext.slice(1)}`;

                    var ua_url = options.getProviderOptions('app.ua_url');
                    if (ua_url) {
                        request_options.headers['User-Agent'] += ` (+${ua_url})`;
                    }
                }
            }

            var lang = options?.getProviderOptions && options.getProviderOptions('locale') || '';
            if (!disable_language) {
                request_options.headers['Accept-Language'] = 
                    lang /* !== '' */
                        ? lang.replace('_', '-') 
                            + (/\-/.test(lang) ? `,${lang.replace(/\-.*$/, '')};q=0.9` : '')
                            + ',en;q=0.7,*;q=0.5'
                        : 'en,*';
            }

            // Custom robot auth headers.
            if (options?.getDomainOptions) {
                const robot_header_name = options.getDomainOptions('robot.header_name');
                const robot_header_value = options.getDomainOptions('robot.header_value');
                if (robot_header_name && robot_header_value) {
                    request_options.headers[robot_header_name] = robot_header_value;
                }
            }

            prepareEncodedUri(request_options, 'uri');

            setCookieFromJar(uri, request_options.headers, options?.jar)

            // Has header begining from "Signature".
            if (Object.keys(request_options.headers).some(key => /^signature/i.test(key))) {
                skip_sig = true;
            }

            if (options?.getDomainOptions && options.getDomainOptions('robot.sig') === false) {
                skip_sig = true;
            }

            if (!skip_sig && (options?.sig || request_sig || CONFIG.ENABLE_SIG) && options?.getSigHeaders) {
                try {
                    options.getSigHeaders(original_uri, function(error, headers) {
                        if (error) {
                            // Skip error.
                            console.error('getSigHeaders error', error);
                            resolve(request_options);
                        } else {
                            Object.assign(request_options.headers, headers);
                            resolve(request_options);
                        }
                    });
                } catch(ex) {
                    console.error('options.getSigHeaders exception', ex);
                    resolve(request_options);    
                }
            } else {
                resolve(request_options);
            }
                
        } catch(ex) {
            reject(ex);
        }
    });
};

/**
 * @public
 * Do HTTP GET request and handle redirects
 * @param url Request uri (parsed object or string)
 * @param {Object} options
 * @param {Number} [options.maxRedirects]
 * @param {Boolean} [options.fullResponse] True if need load full page response. Default: false.
 * @param {Function} [callback] The completion callback function or events.EventEmitter object
 * @returns {events.EventEmitter} The emitter object which emit error or response event
 */
 export function getUrl(url, options, callbacks) {

    var options = options || {};

    var redirect, follow;
    if (options.followRedirect) {
        redirect = 'follow';
        follow = options.maxRedirects || CONFIG.MAX_REDIRECTS;
    }
    if (options.followRedirect === false) {
        redirect = 'manual';
        follow = 0;
    }

    // Custom redirect logic for cookies.
    if (options.followRedirect && options.reuseCookies) {
        redirect = 'manual';
        follow = 0;
    }

    try {
        var request_options;
        prepareRequestOptions({
            // Reviewed.
            uri: url,
            method: 'GET',
            headers: {
                ...{
                    'Accept': '*/*'
                }, 
                ...options.requestHeaders
            },
            timeout: options.timeout || CONFIG.RESPONSE_TIMEOUT,
            redirect: redirect,
            follow: follow
        }, options)
            .then(_request_options => {
                request_options = _request_options;
                return fetchStreamKeepAlive(request_options)
            })
            .then(stream => {

                // Custom inner redirect logic with cookies.
                if (options.followRedirect 
                    && options.reuseCookies 
                    && stream.status >= 300 
                    && stream.status < 400 
                    && stream.headers.location) {

                    if (options.maxRedirects <= 0) {
                        throw new Error('too_many_redirects'); // It's checked in HTML parser
                    }

                    const redirect_options = {...options};

                    redirect_options.maxRedirects = (options.maxRedirects || CONFIG.MAX_REDIRECTS) - 1;

                    const redirectUrl = resolve(url, stream.headers.location);

                    redirect_options.jar = extendCookiesJar(url, redirect_options.jar, stream.headers);                    

                    if (CONFIG.DEBUG) {
                        log('   -- Following redirect from', url, 'to', redirectUrl);
                    }

                    return getUrl(redirectUrl, redirect_options, callbacks);
                }

                if (!options.asBuffer) {
                    stream.setEncoding("binary");
                }
                callbacks.onResponse && callbacks.onResponse(stream, request_options);
            })
            .catch(error => {
                callbacks.onError && callbacks.onError(error);
            });

    } catch (ex) {
        console.error('Error on getUrl for', url, '.\n Error:' + ex);
        callbacks.onError && callbacks.onError(ex);
    }
};

export const getUrlFunctional = getUrl;

var getHead = function(url, options, callbacks) {

    var options = options || {};

    var redirect, follow;
    if (options.followRedirect) {
        redirect = 'follow';
        follow = options.maxRedirects || CONFIG.MAX_REDIRECTS;
    }
    if (options.followRedirect === false) {
        redirect = 'manual';
        follow = 0;
    }
    
    try {
        var request_options;
        prepareRequestOptions({
            // jar: jar,

            // Reviewed.
            uri: url,
            method: 'HEAD',
            timeout: options.timeout || CONFIG.RESPONSE_TIMEOUT,
            redirect: redirect,
            follow: follow
            // No abort controller for head.
        }, options)
            .then(_request_options => {
                request_options = _request_options;
                return fetchStreamAuthorized(request_options);
            })
            .then(response => {
                callbacks.onResponse && callbacks.onResponse(response, request_options);
            })
            .catch(error => {
                callbacks.onError && callbacks.onError(error);
            });

    } catch (ex) {
        console.error('Error on getHead for', url, '.\n Error:' + ex);
        callbacks.onError && callbacks.onError(ex);
    }
};

export const getHeadFunctional = getHead;

export function getCharset(string, doNotParse) {
    var charset;

    if (doNotParse) {
        charset = string.toUpperCase();
    } else if (string) {
        var m = string && string.match(/charset\s*=\s*([\w_-]+)/i);
        charset = m && m[1].toUpperCase();
    }

    return charset;
};

export function encodeText(charset, text) { 
    try {
        var charset = charset || 'UTF-8';

        if (/* v > 0.9 */ Buffer.isEncoding
            && Buffer.isEncoding(charset)) {
            var b = Buffer.from(text, 'binary');
            text = b.toString(charset);
        } else {
            var b = iconv.encode(text, "ISO8859-1");
            text = iconv.decode(b, charset);
            
        }

        // Remove 'REPLACEMENT CHARACTER'.
        text = text.replace(/\uFFFD$/ig, '');

        // Trim. Available only after decode.
        text = text.replace(/^\s+|\s+$/g, '');

        return text;
    } catch(e) {
        return text;
    }
};

export function parseJSONSource(text, decode) {

    try {
        return JSON.parse(decode ? entities.decodeHTML(decode(text)) : entities.decodeHTML(text));
    } catch (ex) {
        // default parser failed. Let's try to forgive
    }

    try {
        return JSON5.parse(decode ? entities.decodeHTML(decode(text)) : entities.decodeHTML(text));
    } catch (ex) {
        // parser failed. Let's try to forgive more
    }    

    var s = text;
    
    // replace opening ( and closing )
    s = s.replace(/^(?:[\s\n\r\t]+)?\(/, '');
    s = s.replace(/(?:[\s\n\r\t]+)?\)$/, ''); 

    // replace multi-line comments
    s = s.replace(/\/\*[^'":{}]+?\*\//g, '');

    // and single-line comments at the end
    s = s.replace(/(?<!https?:)\/\/[^'":{}]+$/gm, ''); 

    // and single-line comments on the new line
    s = s.replace(/^(?:[\s\n\r\t]+)?\/\/.+$/gm, '');

    // this is nuts. replace \' with '. 
    // Ex: https://uncrate.com/mclaren-720s-ride-on-childrens-car/
    // Ex: https://perezhilton.com/bachelorette-hannah-brown-sex-windmill-controversy/
    s = s.replace(/\\"[^"]+\\"/g, function (match) {
        return match.replace(/\\'/g, "'");
    });
    s = s.replace(/"[^"]+"/g, function (match) {
        return match.replace(/\\'/g, "'");
    });

    // escape apostrophies as in dont't-> don\'t (assumably escapes it properly)
    s = s.replace(/"([^"]+)([^\\])'([^"]+)"/g, "\"$1$2\'$3\"");
    
    // replace 'values' with "values" at the end of the lines
    s = s.replace(/:(?:[\s\n\r\t]+)?'([^\']+)\'(?:[\s\n\r\t]+)?([\]}])/g, ':"$1"$2');
    s = s.replace(/:(?:[\s\t]+)?'([^\']+)\'(?:[\s\t]+)?(,)?(?:[\s\t]+)?$/gm, function (match, p1, p2) {        
        return ':"' + p1 + '"' + (p2 ? ',' : '');
    });

    // replace '' with "" for empty values
    s = s.replace(/:(?:[\s\n\r\t]+)?''(?:[\s\n\r\t]+)?([\]},])/g, ':""$1');
    
    // take ids into quotes "" for string values
    s = s.replace(/(,|{)(?:[\s\n\r\t]+)?(\w+)(?:[\s\n\r\t]+)?:(?:[\s\n\r\t]+)?(\"|{)/g, '$1"$2":$3');

    // semicolon or coma at the end
    s = s.replace(/}(?:[\s\n\r\t]+)?[;,](?:[\s\n\r\t]+)?$/g, '}');
    // or coma in between
    s = s.replace(/,(?:[\s\n\r\t]+)?(\}|\])(?:[\s\n\r\t]+)?([,\]}])/g, '$1$2');


    // decode all string values    
    s = s.replace(/:(?:[\s\n\r\t]+)?\"([^"]+[^\\])\"/g, function (match, p1) {
        var str = decode ? entities.decodeHTML(decode(p1)) : entities.decodeHTML(p1);
        str = str.replace(/([^\\])"/g, '$1\\"');
        str = str.replace(/^"/, '\\"');

        return ':"' + str + '"';
    });

    // and avoid line breaks in text values
    s = s.replace(/[\n\r\t]+/g, '');

    // : undefined -> 0
    s = s.replace(/:(?:[\s\n\r\t]+)?undefined/g, ': 0');

    // also, for some reason, many cases with an extra } at the end
    var a = (s.match(/{/g) || []).length;
    var b = (s.match(/}/g) || []).length;
    if (b == a +1) {s = s.replace(/}(?:\s+)?$/, '');}

    return JSON.parse(s);
};

// `ld`: decoded text (see the `decode` param) or parsed objects, one or an array.
export function parseLDSource(ld, uri, type_aliases) {

    if (typeof ld === 'string') {
        try {
            ld = parseJSONSource(ld);
        } catch (ex) {
            log('   -- Error parsing ld-json', uri, ex.message);
            return;
        }
    }

    if (!ld) return;

    if (!(ld instanceof Array)) {
        if (!ld['@type'] && ld['@graph'] && Array.isArray(ld['@graph'])) {
            ld = ld['@graph'];
        } else {
            ld = [ld];
        }
    }

    let ldParsed;

    const getName = function(type) {
        if (!type) return '-';

        let name = String(type).toLowerCase().replace(/[^a-z0-9]/g, '');
        const TYPE_ALIASES = type_aliases || CONFIG.LD_TYPE_ALIASES;
        if (TYPE_ALIASES) {
            const alias = Object.keys(TYPE_ALIASES).find(alias => {
                return TYPE_ALIASES[alias].some(
                    type => name === type.toLowerCase() || name.endsWith(type.toLowerCase())
                );
            })
            if (alias) {
                name = alias;
            }
        }
        return name;
    }

    const pushObj = function(name, obj) {
        if (name) {

            if (!ldParsed) {
                ldParsed = {};
            }

            if (!ldParsed[name]) {
                ldParsed[name] = obj;

            } else {
                if (!Array.isArray(ldParsed[name])) {
                    ldParsed[name] = [ldParsed[name]];
                }
                ldParsed[name].push(obj);
            }
        }
    };

    const addObject = function(obj) {

        if (!obj || !obj['@type']) {
            return;
        }

        const type = Array.isArray(obj['@type']) ? obj['@type'][0] : obj['@type'];
        const name = getName(type);

        lowerCaseKeys(obj, camelCaseKeys);

        pushObj(name, obj);
    };

    for (let i = 0; i < ld.length; i++) {
        try {
            const str = ld[i];
            const obj = typeof str === 'string' ? parseJSONSource(str) : str;
            const objs = Array.isArray(obj) ? obj : [obj];

            for (let j = 0; j < objs.length; j++) {

                // `{ "@context": ..., "@graph": [...] }` - one script with several objects.
                if (objs[j] && !objs[j]['@type'] && Array.isArray(objs[j]['@graph'])) {
                    objs[j]['@graph'].forEach(addObject);
                } else {
                    addObject(objs[j]);
                }
            }

        } catch (ex) {
            log('   -- Error parsing ld-json', uri, ex.message);
        }
    }

    if (ldParsed) {
        return ldParsed;
    }
};

export function findMainLdObjectWithVideo(ld) {

    let json = ld.videoobject || ld.mediaobject;

    if (!json) {
        // Let's find videos in objects with "@type" arrays: ["CreativeWork", "VideoObject"] 
        // or other embeddable entities
        // or entiites attached to main object
        json = Object.values(ld).find((obj) => {
            const type = obj['@type'];
            return Array.isArray(type) 
                    && (type.indexOf('VideoObject') > -1 || type.indexOf('videoobject') > -1)
                || obj.embedUrl
                || obj.video || obj.videoObject;
        });
    }

    // ex.: https://nypost.com/2025/12/16/us-news/obamas-planned-to-meet-with-rob-reiner-and-wife-the-night-couple-was-killed/
    //      https://nypost.com/video/artist-jailed-for-letting-people-touch-her-privates-in-public/
    if (json && (json.video || json.videoObject)) {
        json = json.video || json.videoObject;
    }

    if (json && Array.isArray(json) && json.length === 1) {
        json = json[0];
    }

    return json; // if any
}

/**
 * @public
 * Finds the main VideoObject in parsed LD (see `parseLDSource`).
 * Some sites put a whole `<iframe>` into its `embedUrl`: that is replaced with the iframe's `src`,
 * and `width` and `height` are taken from it when missing.
 * @param {Object} ld Parsed LD.
 * @return {Object} VideoObject, if any.
 * */
export function parseSchemaVideoObject(ld) {

    const json = ld && findMainLdObjectWithVideo(ld);

    if (!json || typeof json.embedUrl !== 'string' || !/^<iframe.*<\/iframe>$/i.test(json.embedUrl)) {
        return json;
    }

    let $iframe = null;

    try {
        $iframe = cheerio.load(json.embedUrl)('iframe');
    } catch (ex) {}

    if ($iframe && $iframe.length == 1 && $iframe.attr('src')) {

        json.embedUrl = $iframe.attr('src');

        if (!json.width && $iframe.attr('width')) {
            json.width = $iframe.attr('width');
        }

        if (!json.height && $iframe.attr('height')) {
            json.height = $iframe.attr('height');
        }
    }

    return json;
}

/**
 * @public
 * Get image size and type.
 * @param {String} uri Image uri.
 * @param {Object} [options] Options.
 * @param {Boolean} [options.cache] False to disable cache. Default: true.
 * @param {Function} callback Completion callback function. The callback gets two arguments (error, result) where result has:
 *  - result.format
 *  - result.width
 *  - result.height
 *
 *  error == 404 if not found.
 * */
 export function getImageMetadata(uri, options, callback){

    if (typeof options === 'function') {
        callback = options;
        options = {};
    }

    options = options || {};

    cache.withCache("image-meta:" + uri, function(callback) {

        var loadImageHead, imageResponseStarted, totalTime, timeout, contentLength;
        var abortController;

        function finish(error, data) {

            if (timeout) {
                clearTimeout(timeout);
                timeout = null;
            } else {
                return;
            }

            // We don't need more data. Abort causes error. timeout === null here so error will be skipped.
            abortController && abortController.abort();

            if (!error && !data) {
                error = 404;
            }

            data = data || {};

            if (options.debug) {
                data._time = {
                    imageResponseStarted: imageResponseStarted || totalTime(),
                    loadImageHead: loadImageHead && loadImageHead() || 0,
                    total: totalTime()
                };
            }

            if (error && error.message) {
                error = error.message;
            }

            if ((typeof error === 'string' && error.indexOf('ENOTFOUND') > -1) ||
                error === 500) {
                error = 404;
            }

            if (error) {
                data.error = error;
            }

            callback(null, data);
        }

        timeout = setTimeout(function() {
            finish("timeout");
        }, options.timeout || CONFIG.RESPONSE_TIMEOUT);

        if (options.debug) {
            totalTime = createTimer();
        }

        async.waterfall([
            function(cb) {

                var imagesizeDone, firstError, firstData, firstSource;

                function finishCb(error, data, source) {

                    // imagesize may call callback twice for http2.
                    if (imagesizeDone) {
                        console.error('  -- Double callback call on getImageMetadata for', {
                            uri: uri, 
                            error: error, 
                            data: data,
                            source: source,
                            firstError: firstError, 
                            firstData: firstData,
                            firstSource: firstSource
                        });
                        return;
                    } else {
                        firstError = error;
                        firstData = data;
                        firstSource = source;
                    }
                    imagesizeDone = true;
                    cb(error, data);
                }

                getUrlFunctional(uri, {
                    timeout: options.timeout || CONFIG.RESPONSE_TIMEOUT,
                    asBuffer: true
                }, {
                    onResponse: function(res) {

                        abortController = res.abortController;

                        var content_type = res.headers['content-type'];

                        if (content_type && content_type !== 'application/octet-stream' && content_type !== 'binary/octet-stream') {

                            if (content_type.indexOf('image') === -1 && !uri.match(/\.(jpg|png|gif|webp)(\?.*)?$/i)) {
                                return finishCb('invalid content type: ' + content_type, undefined, 'onResponse content_type');
                            }
                        }

                        if (res.status == 200) {
                            if (options.debug) {
                                imageResponseStarted = totalTime();
                            }
                            contentLength = parseInt(res.headers['content-length'] || '0', 10);
                            imagesize(res).then(function(data) {
                                if (data && data.type) {
                                    data.format = data.type;
                                }
                                finishCb(null, data, 'imagesize');
                            }, function(error) {
                                finishCb(error, null, 'imagesize');
                            });
                        } else {
                            finishCb(res.status, undefined, 'onResponse !200');
                        }
                    },
                    onError: function(error) {
                        // TODO: One time I had here Error: Callback was already called.
                        finishCb(error, undefined, 'onError');
                    }
                });
            },
            function(data, cb){

                if (options.debug) {
                    loadImageHead = createTimer();
                }

                if (contentLength) {
                    data.content_length = contentLength;
                }

                cb(null, data);
            }
        ], finish);

    }, {
        // Ignore proxy.cache_ttl, if options.cache_ttl === 0 - do not read from cache.
        refresh: options.refresh || options.cache_ttl === 0,
        doNotWaitFunctionIfNoCache: options.doNotWaitFunctionIfNoCache,
        ttl: getMaxCacheTTL(uri, options, CONFIG.IMAGE_META_CACHE_TTL),
        multiCache: options.multiCache
    }, callback);
};

export function getUriStatus(uri, options, callback) {

    if (typeof options === 'function') {
        callback = options;
        options = {};
    }

    options = options || {};

    cache.withCache("status:" + uri, function(cb) {

        var time, timeout;

        function finish(error, data) {

            if (timeout) {
                clearTimeout(timeout);
                timeout = null;
            } else {
                return;
            }

            data = data || {};

            if (error) {
                data.error = error;
            }

            if (options.debug) {
                data._time = time();
            }

            cb(null, data);
        }

        timeout = setTimeout(function() {
            finish("timeout");
        }, options.timeout || CONFIG.RESPONSE_TIMEOUT);

        if (options.debug) {
            time = createTimer();
        }

        getUriStatusPrivate(uri, options, finish);

    }, {
        // Ignore proxy.cache_ttl, if options.cache_ttl === 0 - do not read from cache.
        refresh: options.refresh || options.cache_ttl === 0,
        doNotWaitFunctionIfNoCache: options.doNotWaitFunctionIfNoCache,
        ttl: getMaxCacheTTL(uri, options, CONFIG.IMAGE_META_CACHE_TTL),
        multiCache: options.multiCache
    }, callback);
};

export function getContentType(uriForCache, uriOriginal, options, cb) {

    cache.withCache("content-type:" + uriForCache, function(cb) {

        var timeout, totalTime, abortController;

        function finish(error, headers) {

            if (timeout) {
                clearTimeout(timeout);
                timeout = null;
            } else {
                return;
            }

            // We don't need more data. Abort causes error. timeout === null here so error will be skipped.
            // If 'abortController' not defined, then no request created?
            abortController && abortController.abort();

            var data = {};

            if (options.debug) {
                data._time = totalTime();
            }

            if (error) {
                data.error = error;
            }

            if (data.error && data.error.message) {
                // Compact error if 'reason' available.
                data.error = data.error.message;
            }

            if (!error && !headers) {
                data.error = 408;
            }

            if (headers) {
                data.type = headers['content-type'];
                if (data.type) {
                    data.type = data.type.split(';')[0]; // may have charset after ;
                }

                // no need to keep all other headers in cache. List what's needed.
                if (headers['x-frame-options']) data.x_frame_options = headers['x-frame-options'];
                if (headers['content-security-policy']) data.csp = headers['content-security-policy'];
                if (headers['access-control-allow-origin']) data.allow_origin = headers['access-control-allow-origin'];
                if (headers.request_headers?.origin) data.request_origin = headers.request_headers.origin;
                if (headers['accept-ranges']) data.accept_ranges = headers['accept-ranges'];
                if (headers['url'] && headers['url'] !== uriOriginal) data.url = headers['url'];

                if (options.debug) {
                    data._headers = headers;
                }
            }

            cb(null, data);
        }

        timeout = setTimeout(function() {
            finish("timeout");
        }, options.timeout || CONFIG.RESPONSE_TIMEOUT);

        if (options.debug) {
            totalTime = createTimer();
        }

        function makeCall(uri, method) {

            var methodCaller = method && method === 'GET' ? getUrlFunctional : getHeadFunctional;

            methodCaller(uri, {
                timeout: options.timeout || CONFIG.RESPONSE_TIMEOUT
            }, {
                onResponse: function(res, request_options) {

                    abortController = res.abortController;

                    var error = res.status && res.status != 200 ? res.status : null;

                    if (method !== 'GET'
                        // If method HEAD is not allowed. ex. Amazon S3 (=403)
                        // Try call with GET.
                        && (error === 405 
                            || error === 403 
                            || error === 400 
                            || error === 418
                            || error >= 500
                            // Or ClourFront that gobbles up headers when checking CORS.
                            || (res.headers && !res.headers['access-control-allow-origin']
                                && (res.headers['server'] === 'AmazonS3' || /origin/i.test(res.headers['vary'])) && !error ))) {
                        makeCall(uriOriginal, 'GET');
                        return;
                    }

                    // Final destination url if Fetch follows 301/302 re-directs
                    if (res.url && res.url !== uriOriginal && res.headers) {
                        res.headers.url = res.url;

                    // If we changed the URL to HTTPs ourselves
                    } else if (uri !== uriOriginal && res.headers) {
                        res.headers.url = uri;
                    }

                    if (request_options?.headers && res.headers) {
                        res.headers.request_headers = Object.fromEntries(Object.entries(request_options.headers).map(([k, v]) => [k.toLowerCase(), v]));
                    }

                    finish(error, res.headers);
                },

                onError: function(error) {

                    if (uri !== uriOriginal) {
                        makeCall(uriOriginal, 'HEAD');
                        return;
                    }
                    finish(error);
                }
            });
        }

        // Let's try to upgrade HTTP URLs to HTTPs. 
        // If the upgrade doen't work, repeat with the original `uri`.
        var httpsUri; 
        if (/^http:\/\//.test(uriOriginal)) {
            httpsUri = uriOriginal.replace(/^http:\/\//, 'https://');
        }

        // Call HEAD.
        makeCall(httpsUri || uriOriginal, 'HEAD');

    }, {
        // Ignore proxy.cache_ttl, if options.cache_ttl === 0 - do not read from cache.
        refresh: options.refresh || options.cache_ttl === 0,
        ttl: getMaxCacheTTL(uriOriginal, options),
    }, cb);
};

export function unifyDuration(duration) {
    if (duration && typeof duration === 'string') {

        if (duration.match(/^\d+$/)) {
            // Zero duration is not a valid duration.
            return parseInt(duration) || null;
        }

        try {
            var ms = parseIsoDuration(duration);
        } catch(ex) {
            return null;
        }

        return Math.round(ms / 1000) || null;
    } else {
        return duration;
    }
};

var NOW = new Date().getTime();

var minDate = new Date(1990, 1);

export function unifyDate(date) {

    if (!date) {
        return null;
    }

    if (Array.isArray(date)) {
        if (date.length) {
            date = date[0];
        } else {
            // Empty array.
            return null;
        }
    }

    if (typeof date === "string" && date.match(/^\d+$/)) {
        date = parseInt(date);
    }

    if (typeof date === "number") {

        if (date === 0) {
            return null;
        }

        // Check if date in seconds, not miliseconds.
        if (NOW / date > 100) {
            date = date * 1000;
        }

        date = new Date(date);

        if (date < minDate) {
            return null;
        }

        try {
            return date.toISOString().replace(/T.+$/, ''); // Remove time (no timezone).
        } catch(ex) {
            log(' -- error parsing date', date);
            return null;
        }
    }

    // TODO: time in format 'Mon, 29 October 2012 18:15:00' parsed as local timezone anyway.
    var timestamp = Date.parse(date);

    if (isNaN(timestamp) && date.replace) {
        // allow Z at the end which Node doesn't seem to parse into timestamp otherwise
        // also allow Oct 15th, 2014
        timestamp = Date.parse(date.replace(/Z$/, '').replace(/(\d)(?:th|nd|rd),\s(\d+)$/i, "$1, $2"));
    }

    if (!isNaN(timestamp) && timestamp > 0) {  // check timestamp > 0 to skip likely broken dates like "0001-01-01T00:00:00Z
        var dateStr = new Date(timestamp).toISOString();

        // Remove time if no timezone specified.
        if (!date.match(/Z$/i)                                      // ISO date with Z at and.
            && !date.match(/ \w+$/i)                                // GMT, UTC, ...
            && !date.match(/\d\d:\d\d.*[\+\-]\d\d(:?\d\d)?$/i)) {   // ISO 8601: +1000 -10 (YYYY-MM-DDThh:mm:ss[.sss]±hh:mm)

            dateStr = dateStr.replace(/T.+$/, '')
        }

        return dateStr;
    }

    // Bad date to parse.
    return null;
};


// Maps known lowercase/mixed-case LD field variants to their canonical camelCase spelling.
export function camelCaseKeys(key) {
    return CONFIG.LD_FIELD_ALIASES && CONFIG.LD_FIELD_ALIASES[key] ? CONFIG.LD_FIELD_ALIASES[key] : key;
}

export function lowerCaseKeys(obj, transform) {
    for (var k in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, k)) {
            // Skip inherited keys (e.g. from an already polluted prototype).
            continue;
        }
        // Prototype pollution guard: never copy dangerous keys coming from
        // attacker-controlled JSON (e.g. oembed `{"__proto__":{...}}`).
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
            continue;
        }
        var transformedKey = transform ? transform(k) : k.toLowerCase();
        if (transformedKey != k) {
            obj[transformedKey] = obj[k];
            delete obj[k];
            k = transformedKey;
        }
        if (typeof obj[k] == "object") {
            lowerCaseKeys(obj[k], transform);
        }
    }
};

export function sendLogToWhitelist(uri, context) {

    const {meta, oembed, oembedLinks, whitelistRecord} = context;

    if (!CONFIG.WHITELIST_LOG_URL) {
        return;
    }

    if (/^(https?:)?\/\/[^\/]+\/?$/i.test(uri) 
        || /^(https?:)?\/\/[^\/]+:\d+/.test(uri)) {
        // Skip base domain url and urls with port numbers.
        return;
    }

    const ignorelist_re = /test|staging|sex|porn|fuck|gay|xx|nsfw/;
    if (ignorelist_re.test(uri) || meta && ignorelist_re.test(meta.title + meta['html-title'] + meta.description + meta.keywords)) {
        return;
    }

    const ignoreHostedContext = CONFIG.WHITELIST_LOG_IGNORE_HOSTED_CONTEXT || ['video_src', 'oembed_domain', 'twitter_domain', 'whenWBIR', 'jotFormSrc'];
    if (ignoreHostedContext.some(e => !!context[e]) || whitelistRecord.exclusiveRel) {
        // Try and skip hosted
        return;
    }

    var oembedHref = oembedLinks && oembedLinks.length && oembedLinks[0].href;

    if (oembedHref && oembedHref.match(/\/wp-json\//)) {
        return;
    }

    var data = getWhitelistLogData(meta, oembed, uri);

    if (data) {

        if (whitelistRecord && !whitelistRecord.isDefault) {
            // Check if all detected rels present in whitelist record.
            var hasNew = false;
            for(var key in data) {
                var bits = key.split('_');
                var source = bits[0];
                var rel = bits[1];
                // Skip existing source-rel.
                if (!whitelistRecord[source] || !whitelistRecord[source][rel]) {
                    hasNew = true
                }
            }
            if (!hasNew) {
                return hasNew;
            }
        }

        data.uri = uri;

        if (oembedHref) {
            data.oembed = oembedHref;
        }

        // TODO: check options
        fetchStream({
            qs: data,

            // Reviewed.
            uri: CONFIG.WHITELIST_LOG_URL,
            method: 'GET',
        })
            .then(res => {
                if (res.status !== 200) {
                    console.error('Error logging url:', uri, res.status);
                }
            })
            .catch(error => {
                console.error('Error logging url:', uri, error);
            });
    }
};

export function filterLinks(data, options) {

    var links = data.links;

    for(var i = 0; i < links.length;) {

        var link = links[i];

        // SSL.

        var isImage = link.type.indexOf('image') === 0;
        var isHTML5Video = link.type.indexOf('video/') === 0;

        if (options.filterNonSSL) {

            var sslProtocol = link.href && link.href.match(/^(https:)?\/\//i);
            var hasSSL = link.rel.indexOf('ssl') > -1;

            if (sslProtocol || hasSSL || isImage || isHTML5Video) {
                // Good: has ssl.
            } else {
                // Filter non ssl if required.
                link.error = true;
            }
        }

        // HTML5.

        if (options.filterNonHTML5) {
            var hasHTML5 = link.rel.indexOf('html5') > -1;
            var isReader = link.rel.indexOf('reader') > -1;

            if (hasHTML5 || isImage || isHTML5Video || isReader) {
                // Good: is HTML5.
            } else {
                // Filter non HTML5 if required.
                link.error = true;
            }
        }

        // Max-width.

        if (options.maxWidth) {

            var isImage = link.type.indexOf('image') === 0;
            // TODO: force make html5 video responsive?
            var isHTML5Video = link.type.indexOf('video/') === 0;

            var m = link.media;

            if (m && !isImage && !isHTML5Video) {
                if (m.width && m.width > options.maxWidth) {
                    link.error = true;
                } else if (m['min-width'] && m['min-width'] > options.maxWidth) {
                    link.error = true;
                }
            }
        }

        if (link.error) {
            links.splice(i, 1);
        } else {
            i++;
        }
    }
};

function iterateLinks(links, func) {

    if (links instanceof Array) {

        return links.forEach(func);

    } else if (typeof links === 'object') {

        for(var id in links) {
            var items = links[id];
            if (items instanceof Array) {
                items.forEach(func);
            }
        }
    }
}

export function generateLinksHtml(data, options) {

    // Links may be grouped.

    var links = data.links;

    options.iframelyData = data;

    if (CONFIG.GENERATE_LINK_PARAMS) {
        Object.assign(options, CONFIG.GENERATE_LINK_PARAMS);
    }

    iterateLinks(links, function(link) {
        if (!link.html && !link.type.match(/^image/)) {

            // Force make mp4 video to be autoplay in autoplayMode.
            if (options.autoplayMode && link.type.indexOf('video/') === 0 && link.rel.indexOf('autoplay') === -1) {
                link.rel.push('autoplay');
            }

            var html = htmlUtils.generateLinkElementHtml(link, options);

            if (html) {
                link.html = html;
            }
        }
    });

    if (!data.html) {

        var links_list = [];
        iterateLinks(links, function(link) {
            links_list.push(link);
        });
        var plain_data = Object.assign({}, data, {links:links_list});

        // Prevent override main html field.
        var mainLink = htmlUtils.findMainLink(plain_data, options);

        if (mainLink) {

            var html = mainLink.html;

            if (!html && mainLink.type.match(/^image/)) {

                html = htmlUtils.generateLinkElementHtml(mainLink, options);
            }

            if (html) {
                data.rel = mainLink.rel;
                data.html = html;

                if (mainLink.options) {
                    data.options = mainLink.options;
                }
            }
        }
    }

    data.rel = data.rel || [];
};


//====================================================================================
// Private
//====================================================================================

var getUriStatusPrivate = function(uri, options, cb) {

    try {
        prepareRequestOptions({
            // Reviewed.
            uri: uri,
            method: 'GET',
            timeout: options.timeout || CONFIG.RESPONSE_TIMEOUT,
            follow: CONFIG.MAX_REDIRECTS
        })
            .then(request_options => fetchStream(request_options))
            .then(res => {
                // TODO: may cause AbortError before cb.
                res.abortController.abort();
                var data = {
                    code: res.status,
                    content_type: res.headers && res.headers['content-type'],
                    content_length: res.headers && res.headers['content-length'] ? parseInt(res.headers['content-length'] || '0', 10) : null
                };
                if (options.checkHeaders) {
                    data.headers = res.headers;
                }
                cb(null, data);
            })
            .catch(cb)
    } catch (ex) {
        cb(ex.message);
    }
};

export function createTimer() {

    var timer = new Date().getTime();

    return function() {
        return new Date().getTime() - timer;
    };
};

var SHOPIFY_OEMBED_URLS = ['shopify.com', '/collections/', '/products/'];

function isInterestingPlayer(data, canonical) {
    if (!data || typeof data !== 'string' && !(data.url || data.value)) {
        return false;
    }

    var url = data && (data.url || data.value || data);

    if (/\.(mp4|m4v|m3u8|mp3|swf|webm)(\?.*)?$/i.test(url)
        || /^(https?:)?\/\/\/?$/.test(url)
        || !/^(https?:)?\/\//.test(url)
        || CONFIG.KNOWN_VIDEO_SOURCES.test(url)
        || /^https:\/\/glimmer\.hearstapps.com\/?id=/i.test(url)        
        ) {
        return false;
    }

    if (Array.isArray(canonical)) {
        canonical = canonical[0];
    }
    return url !== canonical;
}

function getWhitelistLogData(meta, oembed, uri) {

    var r = {};

    if (meta) {

        var canonical = meta.canonical || meta.og && meta.og.url || uri;
        var isJetpack = meta.twitter && meta.twitter.card === 'jetpack';
        var isWordpress = oembed && /wp\-embedded\-content/.test(oembed.html) || meta.generator && /wordpress/i.test(meta.generator);
        var isSPIP = meta.generator && /^SPIP/i.test(meta.generator);

        var isShopify = false;
        if (meta.alternate) {
            var alternate = meta.alternate instanceof Array ? meta.alternate : [meta.alternate];
            var oembedLink;
            for(var i = 0; !oembedLink && i < alternate.length; i++) {
                var a = alternate[i];
                if (a && a.type && a.href && a.type.indexOf('oembed') > -1) {
                    oembedLink = a;
                }
            }
            if (oembedLink) {
                for(var i = 0; !isShopify && i < SHOPIFY_OEMBED_URLS.length; i++) {
                    if (oembedLink.href.indexOf(SHOPIFY_OEMBED_URLS[i]) > -1) {
                        isShopify = true;
                    }
                }
            }
        }

        /** 
        r.twitter_photo =
            (meta.twitter && meta.twitter.card === 'photo')
            &&
            (meta.og && meta.og.type !== "article")
            &&
            !isJetpack
            &&
            !isWordpress
            &&
            (meta.twitter && meta.twitter.site !== 'tumblr')
            && (
                (meta.twitter && !!meta.twitter.image)
                ||
                (meta.og && !!meta.og.image)
            );
        */

        r.twitter_player =
            !!meta.twitter && !!meta.twitter.player && isInterestingPlayer(meta.twitter.player.value, canonical);

        r.twitter_stream =
            !!meta.twitter && !!meta.twitter.player && isInterestingPlayer(meta.twitter.player.stream, canonical);

        r.og_video =
            !!meta.og && !!meta.og.video
            && isInterestingPlayer(meta.og.video.url, canonical);

        var ld = meta.ld;
        if (ld) {
            var json = ld.videoobject || ld.mediaobject;
            if (!json) { // try to find video attached to main object
                var mainObjWithVideo = ld && Object.values(ld).find((obj) => obj.video || obj.videoObject);
                if (mainObjWithVideo) {
                    json = mainObjWithVideo.video || mainObjWithVideo.videoObject;
                }
            }

            if (json) {
                var embedURL = json.embedUrl || json.contentUrl;
                r.embedURL = isInterestingPlayer(embedURL, canonical);
            }
        }

    }

    if (oembed && oembed.type && oembed.type !== 'link' && !(isWordpress || isSPIP)) {
        r['oembed_' + oembed.type] = true;
    }

    var hasTrue = false;
    var result = {};
    for(var k in r) {
        if (r[k]) {
            result[k] = r[k];
            hasTrue = true;
        }
    }

    return hasTrue && result;
}

export function getIframelyErrorShortCode(error) {

    var iframelyError;
    if (iframelyError = error.iframelyError) {
        return iframelyError.origin_code || iframelyError.origin_status || iframelyError.status || iframelyError.code;
    }

    if (error.responseCode) {
        // 'http error'
        return error.responseCode;
    }

    if (error.error && error.error.code) {
        // 'request error'
        return error.error.code
    }

    return error.code;
};

/**
 * @public
 * Generate slug for provider based on domain name of URL provided
 * @param url Request uri string
 */
export function getProviderName(url) {

    try {
        var domain = url.match(/^https?:\/\/([^\/\?#]+)/)[1];
        var provider = domain.match(/([^\.\/\?]+)\.(?:com?\.)?[a-z]+$/)[1];
        return provider.replace(/\./g, '-');
    } catch(ex) {
        return undefined;
    }
}

function extractDomain(uri) {
    var m = uri.toLowerCase().match(/^(?:https?:\/\/)?(?:www\.)?([^/\?]+)/i);
    if (m) {
        return m[1];
    } else {
        return null;
    }
}
// Url without userinfo and with normalized host (e.g. `http://u:p@127.1/` -> `http://127.0.0.1/`),
// so ignore regexps anchored right after `https?://` can't be bypassed.
function normalizeUrlForMatching(url) {
    try {
        const parsed = new URL(url);
        parsed.username = '';
        parsed.password = '';
        return parsed.href;
    } catch {
        return null;
    }
}

export function matchesUrlRegexps(url, regexps) {
    if (!url || !Array.isArray(regexps)) {
        return false;
    }
    const normalizedUrl = normalizeUrlForMatching(url);
    return regexps.some(re => re instanceof RegExp
        && (re.test(url) || (normalizedUrl && normalizedUrl !== url && re.test(normalizedUrl))));
}

export function isBlocked(url, options, cb) {
    // list of regex blocklisted by the user
    var blocklist = options.getProviderOptions('blacklist');
    var domain = extractDomain(url);

    return  blocklist 
        && Array.isArray(blocklist)
        && blocklist.some(function(item) {
            if (item instanceof RegExp) {
                return item.test(url);
            } else if (typeof item === 'string') {

                // Remove www.
                item = item.replace(/^www\./gi, '');
                // Escape dots
                item = item.replace(/\./gi, '\\.');
                // "*" -> /.+/
                item = item.replace(/\*/gi, '.+');

                var re = new RegExp('^' + item + '$');

                return re.test(domain);
            }
        });
}

export function filterSameObjects(array) {
    const seen = new Set();
    return array.filter(obj => {
        // Generate JSON with sorted keys.
        const key = JSON.stringify(Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b))));
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}
