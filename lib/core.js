
    import * as urlLib from 'url';
    import * as pluginUtils from './loader/utils.js';
    import * as utils from './utils.js';
    import log from '../logging.js';
    import { getOembed } from './oembed.js';
    import * as oembedUtils from './plugins/system/oembed/oembedUtils.js';    
    import * as pluginLoader from './loader/pluginLoader.js';
    import requestWrapper from './request.js';
    import { cache } from './cache.js';
    import { writeMetaRecords } from './withCache.js';

    import * as htmlUtils from './html-utils.js';
    import * as metaUtils from './plugins/system/meta/utils.js';
    import mediaPlugin from './plugins/validators/media.js';
    import { difference, intersection, normalizeQueryOptionValue } from '../utils.js';

    const plugins = pluginLoader._plugins,
        pluginsModules = pluginLoader._pluginsModules,
        providedParamsDict = pluginLoader._providedParamsDict,
        pluginsList = pluginLoader._pluginsList,
        usedParamsDict = pluginLoader._usedParamsDict,
        postPluginsList = pluginLoader._postPluginsList,
        templates = pluginLoader._templates,
        PLUGIN_METHODS = pluginUtils.PLUGIN_METHODS;

    // Keys must be synced with `lib/loader/utils.js: DEFAULT_PARAMS`.
    const utilsModules = {
        utils,
        htmlUtils,
        metaUtils,
        oembedUtils,
        plugins: pluginsModules,
        prepareLinkMedia: mediaPlugin.prepareLink,
        log,
        cache
    };

    // `getCached` returns a `withCache` plugin's cached result (withCache.js).
    function isGetDataMethod(name) {
        return name === 'getData' || name === 'getCached';
    }

    function isGetVarsMethod(name) {
        return name === "getVars" || CONFIG.GET_VARS_METHODS && name in CONFIG.GET_VARS_METHODS
    }

    /*
     * Recursively finds plugin methods to run, including 'mixins' and dependencies (up and down by tree).
     * */
    function findPluginMethods(opts) {
        const {pluginId, loadedParams, pluginsUrlMatches, usedMethods, usedParams, methods, scannedPluginsIds, usedDomains, getVarsInfo, mandatoryParams} = opts;

       /*
        * Params:
        *
        *
        * pluginId - id of plugin where methods to run will be found.
        *
        *
        * loadedParams - list of currently loaded params keys.
        * var loadedParams = Object.keys(context);
        * loadedParams = ['cb', 'uri', 'title', 'meta']
        *
        *
        * pluginsUrlMatches - dict of urlMatches for specific plugins.
        * pluginsUrlMatches = {
        *   pluginId: matchObj
        * }
        *
        *
        * usedMethods - global dict with registered to run, or finished methods.
        * This is used control each async function state.
        * usedMethods = {
        *   pluginId: {
        *       methodName1: false, // - method registered to run.
        *       methodName2: true,  // - method finished.
        *   }
        * }
        *
        *
        * usedParams - global dict of params used or asked to use in searched plugins.
        * This dict used to determine new params (mandatory params), which could be used in some new plugins.
        * E.g. plugin can return 'youtube_data' param. And then core will find plugins which will use 'youtube_data' to provide embed code.
        * This is used for "go down by tree" algorithm.
        * usedParams = {
        *   paramName: true
        * }
        *
        *
        * methods - result methods to run list. This is main returned value.
        * methods = [{
        *   pluginId: pluginId,
        *   name: methodName,
        *   handle: <function>
        * }]
        *
        *
        * scannedPluginsIds - all plugins scanned in one 'runPlugins' iteration with single loadedParams set.
        * Used to prevent recursion in one iteration.
        * scannedPluginsIds = {
        *   pluginId: true
        * }
        *
        *
        * mandatoryParams - list of new params not used by plugins. Core will find what can use them.
        * 'mandatoryParams' enables mandatory mode: function will use _only_ methods which has this input 'mandatoryParams'.
        * This is used for "go down by tree" algorithm.
        * var mandatoryParams = difference(loadedParams, Object.keys(usedParams));
        * mandatoryParams = [
        *   paramName
        * ]
        *
        * */

        // Do not process plugin twice (if recursive dependency).
        if (pluginId in scannedPluginsIds) {
            return;
        }

        var plugin = plugins[pluginId];
        if (!plugin) {
            return;
        }

        // Register result array.
        scannedPluginsIds[plugin.id] = true;

        // Process all mixins.
        if (!mandatoryParams) {
            var mixins = plugin.module.mixins;
            if (mixins) {
                for(var i = 0; i < mixins.length; i++) {
                    findPluginMethods({...opts, pluginId: mixins[i]});
                }
            }
        }

        var usedPluginMethods = usedMethods[plugin.id] = usedMethods[plugin.id] || {};

        // Check each plugin method.
        for(var i = 0; i < PLUGIN_METHODS.length; i++) {

            var method = PLUGIN_METHODS[i];

            if (method in plugin.methods) {

                // Skip used method.
                if (usedPluginMethods && (method in usedPluginMethods)) {
                    continue;
                }

                var params = plugin.methods[method];

                // If mandatory params mode.
                if (mandatoryParams && mandatoryParams.length > 0) {
                    if (intersection(params, mandatoryParams).length === 0) {
                        // Skip method if its not using mandatory params.
                        continue;
                    }
                }

                var absentParams = difference(params, loadedParams);

                // If "__" (as in "__statusCode") or "...Error" (as in "oembedError") 
                // super mandatory params are absent - skip the plugin.
                var hasMandatoryParams = false;
                for(var j = 0; j < absentParams.length && !hasMandatoryParams; j++) {
                    var param = absentParams[j];
                    if (param.substr(0, 2) === "__" || /error$/i.test(param)) {
                        hasMandatoryParams = true;
                    }
                }
                if (hasMandatoryParams) {
                    continue;
                }

                // 'ulrMatch' workaround.
                // Each plugin can have own match, or no match at all.
                var urlMatchParamIdx = absentParams.indexOf('urlMatch');
                if (urlMatchParamIdx > -1) {
                    if (pluginsUrlMatches[pluginId]) {
                        // If 'urlMatch' for plugin found - remove from 'absentParams'.
                        absentParams.splice(urlMatchParamIdx, 1);
                    } else {
                        // Skip method with 'urlMatch' required. Match not found for that plugin.
                        continue;
                    }
                }

                if (absentParams.length > 0) {

                    // This branch finds methods in upper dependencies tree.

                    var pluginsId = findPluginsForAbsentParams(absentParams, usedDomains, usedParams);

                    // Find absent params in other plugins 'provides' attribute.
                    for(var j = 0; j < pluginsId.length; j++) {
                        var foundPluginId = pluginsId[j];
                        findPluginMethods({...opts, pluginId: foundPluginId, mandatoryParams: undefined});
                    }

                } else {

                    if (!getVarsInfo.lastIteration && isGetVarsMethod(method)) {

                        getVarsInfo.pendingMethods = true;

                    } else {

                        // This branch goes down by the tree.
    
                        // Mark method used but not finished.
                        usedPluginMethods[method] = 1;
    
                        // Method will run, store in result set.
                        methods.push({
                            pluginId: pluginId,
                            name: method,
                            handle: plugin.module[method]
                        });
                    }
                }
            }
        }
    }

    /*
    * Run list of methods.
    * */
    function runMethods(methods, context, pluginsUrlMatches, options, asyncMethodCb) {

        // Sync results list.
        var results = [];

        for(var i = 0; i < methods.length; i++) {
            (function() {

                var method = methods[i];

                var plugin = plugins[method.pluginId];

                var params = plugin.methods[method.name];

                var args = [];

                if (options.debug) {
                    var methodTimer = utils.createTimer();
                }

                var asyncMethod = false;

                var timeout;

                // Result callback for both sync and async methods.
                var callback = function(error, data) {

                    if (timeout) {
                        clearTimeout(timeout);
                        timeout = null;
                    } else if (asyncMethod) {
                        return;
                    }

                    if (data) {
                        for(var key in data) {
                            var v = data[key];
                            if (v === null || (typeof v === 'undefined') || (typeof v === 'number' && isNaN(v))) {
                                delete data[key];
                            }
                        }
                    }

                    var result = {
                        method: method,
                        data: data
                    };

                    if (options.debug) {
                        result.time = methodTimer();
                    }

                    if (error) {

                        if (error.code) {
                            var statusCode = error.code;
                            error = {};
                            error[SYS_ERRORS.responseStatusCode] = statusCode;
                        }

                        if (error instanceof Error) {
                            error = error.toString();
                        }

                        result.error = error;
                    }

                    // TODO: rerun plugins check.

                    if (asyncMethod) {
                        // Grant real async if callback was called before function return.
                        process.nextTick(function() {
                            asyncMethodCb(null, [result]);
                        });
                    } else {

                        // Mark method finished - later, on results callback.
                        results.push(result);
                    }
                };

                // Prepare specific params (cb, urlMatch).
                for(var j = 0; j < params.length; j++) {

                    var param = params[j];

                    if (param === 'cb') {

                        // Generate callback param.
                        asyncMethod = true;
                        args.push(callback);

                        continue;

                    } else if (param === 'urlMatch') {

                        // Generate 'urlMatch' param depending on plugin.
                        args.push(pluginsUrlMatches[method.pluginId]);

                        continue;
                    }

                    args.push(context[param]);
                }

                try {

                    // TODO: check timeout for async method.
                    if (asyncMethod) {
                        timeout = setTimeout(function() {
                            // In case of async timeout - call 'callback' with error param.
                            callback(SYS_ERRORS.timeout);
                        }, options.timeout || CONFIG.RESPONSE_TIMEOUT);
                    }

                    // Call method.
                    // console.log('-- run method:', method.pluginId, method.name)
                    var result = method.handle.apply(plugin.module, args);

                } catch(ex) {

                    // Immediately stop method with error.
                    callback(ex);

                    if (!asyncMethod) {
                        // Prevent run sync callback.
                        asyncMethod = true;

                    }
                }

                // Sync callback.
                if (!asyncMethod) {
                    callback(null, result);
                } else if (result) {
                    console.error("   -- Async plugin returned data, but async call of `cb` expected:", method.pluginId + "." + method.name);
                }

            })();
        }

        // Call sync methods result in next tick (imitate real async).
        if (results.length) {
            process.nextTick(function() {
                asyncMethodCb(null, results);
            });
        }
    }

    /*
    * Single iteration of run plugins wave.
    * */
    function runPluginsIteration({requiredPlugins, context, pluginsUrlMatches, usedMethods, usedParams, usedDomains, getVarsInfo, options, asyncMethodCb}) {

        var loadedParams = Object.keys(context);

        // var mandatoryParams = difference(loadedParams, Object.keys(usedParams));

        // Reset scanned plugins for each iteration.
        var scannedPluginsIds = {};

        // Methods to run will be here.
        var methods = [];

        // Find methods in each required plugin.
        for(var i = 0; i < requiredPlugins.length; i++) {
            var plugin = requiredPlugins[i];
            findPluginMethods({pluginId: plugin.id, loadedParams, pluginsUrlMatches, usedMethods, usedParams, methods, scannedPluginsIds, usedDomains, getVarsInfo});
        }

        // If has new unused params (mandatoryParams) - then find plugins which can use them.
        // if (mandatoryParams && mandatoryParams.length > 0) {

        //     var secondaryPlugins = findPluginsForMandatoryParams(mandatoryParams, usedDomains);

        //     // Find methods in plugins, which can use mandatory params.
        //     for(var i = 0; i < secondaryPlugins.length; i++) {
        //         var pluginId = secondaryPlugins[i];
        //         findPluginMethods({pluginId, loadedParams, pluginsUrlMatches, usedMethods, usedParams, methods, scannedPluginsIds, usedDomains, mandatoryParams});
        //     }
        // }

        // Run found methods.
        runMethods(methods, context, pluginsUrlMatches, options, asyncMethodCb);

        return methods.length;
    }

    function getPluginsSet(uri, options, usedParams) {

        var initialPlugins = [],
            usedDomains,
            isDomainPluginsMode = false,
            pluginsUrlMatches = {};

        if (options.fetchParam) {

            var paramPlugins = providedParamsDict[options.fetchParam];
            if (paramPlugins && paramPlugins.length) {

                // Store dependency param. Need to determine mandatory params in feature.
                usedParams[options.fetchParam] = true;

                for(var k = 0; k < paramPlugins.length; k++) {
                    var foundPluginId = paramPlugins[k];
                    initialPlugins.push(plugins[foundPluginId]);
                }
            }

        } else {

            const domain = pluginLoader.getDomainForPlugin(uri);

            var pluginMatchesByDomains = {};

            function registerDomainPlugin(plugin, match) {
                usedDomains = usedDomains || {};
                usedDomains[plugin.domain] = true;
                var domainPlugins = pluginMatchesByDomains[plugin.domain] = pluginMatchesByDomains[plugin.domain] || {};
                domainPlugins[plugin.id] = !!match;

                if (plugin.mixinAllGeneric) {
                    options.mixAllWithDomainPlugin = true;
                }
            }

            if (!options.useOnlyGenericPlugins) {

                for(var i = 0; i < pluginsList.length; i++) {
                    var plugin = pluginsList[i];

                    var match = plugin.pluginMatchesUrl(domain, uri);

                    if (match) {
                        if (match === true) {
                            // Match without regexp.
                            registerDomainPlugin(plugin, null);
                        } else {
                            registerDomainPlugin(plugin, match);
                            pluginsUrlMatches[plugin.id] = match;
                        }
                    }
                }
            }

            function addAllGeneric() {
                // Use all generic plugins.
                for(var i = 0; i < pluginsList.length; i++) {
                    var plugin = pluginsList[i];
                    if (!plugin.domain 
                        && !plugin.custom 
                        // dataMode - enables data plugins
                        && (options.dataMode || !plugin.data)) {

                        var match = plugin.pluginReMatchesUrl(domain, uri);
                        if (match) {
                            pluginsUrlMatches[plugin.id] = match;
                        }

                        // match = result; - url matched plugin.re.
                        // match = undefined; - domain has no plugin.re.
                        // match = false - plugin has re, and no match.
                        if (match !== false) {
                            initialPlugins.push(plugin);
                        }
                    }
                }
            }

            // In domain debug: add all plugins before domain plugins to make them low priority.
            if (options.mixAllWithDomainPlugin || options.dataMode) {
                addAllGeneric();
            }

            for(var d in pluginMatchesByDomains) {
                var domainPlugins = pluginMatchesByDomains[d];

                var matchedPluginsNames = [];

                // Find domain plugins with re match.
                for(var pluginId in domainPlugins) {
                    var match = domainPlugins[pluginId];
                    if (match) {
                        matchedPluginsNames.push(pluginId);
                    }
                }

                // Add all domain plugins without re.
                // Old: If no re match - use only non-re domain plugins.
                //if (matchedPluginsNames.length === 0) {
                    for(var pluginId in domainPlugins) {
                        var plugin = plugins[pluginId];
                        if (!plugin.re.length) {
                            matchedPluginsNames.push(pluginId);
                        }
                    }
                //}

                for(var i = 0; i < matchedPluginsNames.length; i++) {
                    var pluginId = matchedPluginsNames[i];
                    isDomainPluginsMode = true;
                    initialPlugins.push(plugins[pluginId]);
                }
            }

            // If not domain or no domain plugins - fill with generic.
            if (initialPlugins.length === 0) {
                addAllGeneric();
            }

            function addOneMorePlugin(pluginId) {
                var exists = initialPlugins.find(function(plugin) {
                    return plugin.id === pluginId;
                });
                if (!exists) {
                    initialPlugins.push(plugins[pluginId]);
                }
            }

            if (options.forceParams) {
                // TODO: replace forEach
                options.forceParams.forEach(function(param) {

                    var paramPlugins = providedParamsDict[param];
                    if (paramPlugins && paramPlugins.length) {

                        // Store dependency param. Need to determine mandatory params in feature.
                        usedParams[param] = true;

                        for(var k = 0; k < paramPlugins.length; k++) {
                            var foundPluginId = paramPlugins[k];
                            addOneMorePlugin(foundPluginId);
                        }
                    }
                });
            }
        }

        return {
            initialPlugins: initialPlugins,
            pluginsUrlMatches: pluginsUrlMatches,
            usedDomains: usedDomains,
            isDomainPluginsMode: isDomainPluginsMode
        };
    }

    /*
    * Find plugins which can use 'mandatoryParams'.
    *
    * Find only generic plugins or plugins from matched domain.
    * */
    function findPluginsForMandatoryParams(mandatoryParams, usedDomains) {

        var foundPluginsDict = {},
            result = [];

        // TODO: gather secondaryPlugins by dict, who uses mandatory params. Not full for-loop.
        for(var i = 0; i < mandatoryParams.length; i++) {
            var pluginsIds = usedParamsDict[mandatoryParams[i]];
            if (pluginsIds) {
                for(var j = 0; j < pluginsIds.length; j++) {
                    var pluginId = pluginsIds[j];
                    var plugin = plugins[pluginId];
                    // Prevent duplicates.
                    // Find only generic plugins or plugins from matched domain.
                    // Skip custom plugins.
                    if (!(pluginId in foundPluginsDict) && !plugin.custom && (!plugin.domain || (usedDomains && (plugin.domain in usedDomains)))) {
                        foundPluginsDict[pluginId] = true;
                        result.push(pluginId);
                    }
                }
            }
        }

        return result;
    }

    /*
    * Find plugins which can produce 'absentParams'.
    *
    * Find only generic plugins or plugins from matched domain.
    * */
    function findPluginsForAbsentParams(absentParams, usedDomains, usedParams) {

        var foundPluginsDict = {},
            result = [];

        for(var i = 0; i < absentParams.length; i++) {
            var param = absentParams[i];
            // Find absent params in other plugins 'provides' attribute.
            var paramPlugins = providedParamsDict[param];
            if (paramPlugins && paramPlugins.length) {
                for (var j = 0; j < paramPlugins.length; j++) {
                    var pluginId = paramPlugins[j];
                    var plugin = plugins[pluginId];
                    // Prevent duplicates.
                    // Find only generic plugins or plugins from matched domain.
                    if (!(pluginId in foundPluginsDict) && (!plugin.domain || (usedDomains && (plugin.domain in usedDomains)))) {
                        usedParams[param] = true;
                        foundPluginsDict[pluginId] = true;
                        result.push(pluginId);
                    }
                }
            }
        }

        return result;
    }

    function runPostPluginsIterationCall(methodName, iterationPluginContexts) {

        for(var i = 0; i < postPluginsList.length; i++) {
            (function() {

                var plugin = postPluginsList[i];
                var handle = plugin.module[methodName];


                if (!handle) {
                    return;
                }

                var iterationPluginContext = iterationPluginContexts[plugin.id] = iterationPluginContexts[plugin.id] || {};

                try {

                    handle.apply(plugin.module, [iterationPluginContext]);

                } catch(ex) {

                    console.error("   -- Post plugin error in", plugin.id + "." + methodName, ex);
                }

            })();
        }
    }

    function runPostPlugins(link, dataRecord, usedMethods, context, pluginsContexts, iterationPluginContexts, options, asyncMethodCb) {

        // Sync results list.
        var results = [];

        for(var i = 0; i < postPluginsList.length; i++) {
            (function() {

                // This will prevent lower priority plugins if previous _sync_ plugin placed link.error.
                if (link.error) {
                    return;
                }

                var plugin = postPluginsList[i];
                var method = {
                    pluginId: plugin.id,
                    name: 'prepareLink',
                    handle: plugin.module['prepareLink']
                };
                var params = plugin.methods[method.name];

                var args = [];

                var asyncMethod = false;

                var timeout;

                // Result callback for both sync and async methods.
                var callback = function(error, data) {

                    if (timeout) {
                        clearTimeout(timeout);
                        timeout = null;
                    } else if (asyncMethod) {
                        return;
                    }

                    var result = {
                        method: method,
                        data: data
                    };

                    if (error) {
                        if (error instanceof Error) {
                            error = error.stack;
                        }
                        console.error("   -- Post plugin error in", plugin.id + "." + method.name, error);
                    }

                    if (asyncMethod) {

                        // Grant real async if callback was called before function return.
                        process.nextTick(function() {
                            // Call 'asyncMethodCb' only for async post plugin, because core must wait it.
                            asyncMethodCb(null, [result]);
                        });
                    } else {

                        // Mark method finished - later, on results callback.
                        results.push(result);
                    }
                };

                // Prepare specific params (cb, urlMatch).
                for(var j = 0; j < params.length; j++) {

                    var param = params[j];

                    if (param === 'cb') {

                        // Generate callback param.
                        asyncMethod = true;
                        args.push(callback);

                        continue;

                    } else if (param === 'link') {

                        // Generate 'link' param.
                        args.push(link);

                        continue;

                    } else if (param === 'pluginContext') {

                        var pluginContext = pluginsContexts[plugin.id] = pluginsContexts[plugin.id] || {};

                        // Generate 'pluginContext' param.
                        args.push(pluginContext);

                        continue;

                    } else if (param === 'iterationPluginContext') {

                        var iterationPluginContext = iterationPluginContexts[plugin.id] = iterationPluginContexts[plugin.id] || {};

                        // Generate 'pluginContext' param.
                        args.push(iterationPluginContext);

                        continue;

                    } else if (param === 'plugin') {

                        args.push(plugins[dataRecord.method.pluginId]);

                        continue;

                    } else if (param === 'templates') {

                        args.push(templates);

                        continue;
                        
                    }

                    args.push(context[param]);
                }

                var usedPluginMethods = usedMethods[plugin.id] = usedMethods[plugin.id] || {};
                usedPluginMethods[method.name] = (usedPluginMethods[method.name] || 0) + 1;

                try {

                    // TODO: check timeout for async method.
                    if (asyncMethod) {
                        timeout = setTimeout(function() {
                            // In case of async timeout - call 'callback' with error param.
                            callback(SYS_ERRORS.timeout);
                        }, options.timeout || CONFIG.RESPONSE_TIMEOUT);
                    }

                    // Call method.
                    var result = method.handle.apply(plugin.module, args);

                } catch(ex) {

                    // Immediately stop method with error.
                    callback(ex);

                    if (!asyncMethod) {
                        // Prevent run sync callback again.
                        asyncMethod = true;

                    }
                }

                // Sync callback.
                if (!asyncMethod) {
                    callback(null, result);
                }

            })();
        }

        // Call sync methods result in next tick (imitate real async).
        if (results.length) {
            process.nextTick(function() {
                asyncMethodCb(null, results);
            });
        }
    }

    function getResultErrorMessages(result, allResults) {

        if (!result) {
            return false;
        }

        for(var i = 0; i < result.length; i++) {
            var r = result[i];
            if (r.error) {
                // Get message from plugin error.
                useMessage(allResults, r.error);
            }
        }
    }

    function useResult(usedMethods, context, pluginsContexts, allResults, result, options, asyncMethodCb) {

        if (!result) {
            return false;
        }

        var hasNewData = false;

        for(var i = 0; i < result.length; i++) {

            var r = result[i];

            // Mark method finished.
            // Mark synced to asyncMethodCb call.
            var method = r.method;
            var usedPluginMethods = usedMethods[method.pluginId];
            usedPluginMethods[method.name] = usedPluginMethods[method.name] - 1;

            if (r.error && options.debug) {
                console.error("   -- Plugin error", method.pluginId, method.name, r.error);
            }

            // Collect total result.
            allResults.allData.push(r);

            if (r.data && r.data.title && !context.title) {
                // Store title.
                context.title = r.data.title;
            }

            // Merge data to context.
            if (r.data) {

                if (!(r.data instanceof Object)) {

                    // Check if method result is Object.

                    console.error('Non object returned in', r.method.pluginId, r.method.name);

                    r.error = 'Non object returned';

                } else if (isGetDataMethod(r.method.name)) {

                    // Extend context with 'getData' result.

                    for(var key in r.data) {

                        if (key === 'message') {

                            // Get message from plugin data.
                            useMessage(allResults, r.data);

                        } else {

                            if (key === 'htmlparser') {
                                // Debug http2 state.
                                allResults.h2 = r.data.htmlparser.h2;
                            }

                            const dataValue = r.data[key];

                            // First data has priority, do not override it.
                            // whitelistRecord - exception for oembed plugin.
                            if (!(key in context) || key === 'whitelistRecord') {
                                context[key] = dataValue;
                                hasNewData = true;
                            } else {
                                // Make arrays from `__key` values.
                                if (key.startsWith('__')) {
                                    if (!Array.isArray(context[key])) {
                                        // Init array from non array value.
                                        context[key] = [context[key]];
                                    }
                                    if (Array.isArray(dataValue)) {
                                        // Join arrays without duplicating existing items.
                                        const uniqueValues = dataValue.filter(value => !context[key].includes(value));
                                        if (uniqueValues.length) {
                                            context[key] = context[key].concat(uniqueValues);
                                            hasNewData = true;
                                        }
                                    } else if (!context[key].includes(dataValue)) {
                                        // Do not insert existing value.
                                        context[key].push(dataValue);
                                        hasNewData = true;
                                    }
                                }
                            }
                        }
                    }

                } else if (r.method.name === "getMeta") {

                    // Extend unified meta.

                    for(var key in r.data) {
                        var v = r.data[key];

                        // TODO: postprocessing meta plugins.

                        if (key === 'date') {
                            v = utils.unifyDate(v);
                            if (!v) {
                                // Disable invalid date.
                                r.data[key] = v;
                            }
                        }

                        if (key === 'duration') {
                            v = utils.unifyDuration(v);
                            if (!v) {
                                // Disable invalid duration.
                                r.data[key] = v;
                            }
                        }

                        if (key === 'title' || key === 'canonical') {
                            if (v instanceof Array) {
                                v = v[0];
                            }
                        }

                        if (key === 'author' && v.match && v.match(/^https?:\/\//)) {
                            key = 'author_url';
                        }

                        if (key === 'author' && /^admin|user/i.test(v)) {
                            v = '';
                        }

                        if (typeof v === 'string' && /^{{.+}}$/.test(v)) {
                            v = ''; // template wasn't pre-rendered, ignore
                        }

                        if (v !== '' && v !== null && ((typeof v === 'string' && !/^\s+$/.test(v)) || typeof v === 'number')) {

                            // Check meta plugins order.
                            allResults.meta._sources = allResults.meta._sources || {};

                            var prevOrder = null, nextOrder = null, pluginId = allResults.meta._sources[key];

                            if (pluginId && plugins[pluginId] && plugins[r.method.pluginId]) {
                                prevOrder = plugins[pluginId].order;
                                nextOrder = plugins[r.method.pluginId].order;
                            }

                            if (!prevOrder || !nextOrder || prevOrder < nextOrder) {
                                allResults.meta[key] = v;
                                allResults.meta._sources[key] = r.method.pluginId;
                            }
                        }
                    }
                } else if (isGetVarsMethod(r.method.name)) {

                    var result_data = r.data;

                    // Set specific alias as key.
                    if (CONFIG.GET_VARS_METHODS && r.method.name in CONFIG.GET_VARS_METHODS) {
                        var key = CONFIG.GET_VARS_METHODS[r.method.name];
                        result_data = {
                            [key]: r.data
                        };
                    }

                    for(var key in result_data) {
                        var v = result_data[key];

                        // TODO: work with arrays?
                        if (v !== '' && v !== null && ((typeof v === 'string' && !/^\s+$/.test(v)) || typeof v === 'number' || typeof v === 'object')) {

                            // Check meta plugins order.
                            allResults.vars._sources = allResults.vars._sources || {};

                            var prevOrder = null, nextOrder = null, prevPluginId = allResults.vars._sources[key];

                            if (prevPluginId && plugins[prevPluginId] && plugins[r.method.pluginId]) {
                                prevOrder = plugins[prevPluginId].order;
                                nextOrder = plugins[r.method.pluginId].order;
                            }

                            var oldValue = allResults.vars[key];

                            var newValueOverrides = !prevOrder || !nextOrder || prevOrder < nextOrder;

                            if (typeof v === 'object' && typeof oldValue === 'object' || Array.isArray(oldValue)) {

                                var isArrayMode = Array.isArray(v) || Array.isArray(oldValue);

                                if (isArrayMode) {
                                    // Join arrays mode.
                                    if (!Array.isArray(v)) {
                                        v = [v];
                                    }
                                    if (!Array.isArray(oldValue)) {
                                        oldValue = [oldValue];
                                    }

                                    // Keep order by priority.
                                    if (newValueOverrides) {
                                        allResults.vars[key] = oldValue.concat(v);
                                    } else {
                                        allResults.vars[key] = v.concat(oldValue);
                                    }

                                    allResults.vars[key] = utils.filterSameObjects(allResults.vars[key]);

                                } else {
                                    // Merge object mode. Prevent mutation.
                                    if (newValueOverrides) {
                                        // Extend existing object.
                                        allResults.vars[key] = Object.assign({}, oldValue, v);
                                    } else {
                                        // Extend with old values on top.
                                        allResults.vars[key] = Object.assign({}, v, oldValue);
                                    }
                                }

                                if (!Array.isArray(allResults.vars._sources[key])) {
                                    // Convert sources list to array.
                                    allResults.vars._sources[key] = [allResults.vars._sources[key]];
                                }
                                allResults.vars._sources[key].push(r.method.pluginId);
                                    
                            } else if (newValueOverrides) {

                                // Assign new non object value.
                                allResults.vars[key] = v;
                                allResults.vars._sources[key] = r.method.pluginId;
                            }
                        }
                    }
                }
            }
        }

        // After new context received - launch link post plugins.

        var iterationPluginContexts = {};

        var hasData = false;
        for(var i = 0; i < result.length && !hasData; i++) {
            var r = result[i];
            if (r.data && !r.error && r.method.name === 'getLink' || r.method.name === 'getLinks' || r.method.name === 'prepareLink') {
                var links;
                if (r.method.name === 'prepareLink') {
                    links = r.data && r.data.addLink;
                } else {
                    links = r.data;
                }
                if (links) {
                    hasData = true;;
                }
            }
        }

        if (hasData) {
            runPostPluginsIterationCall('startIteration', iterationPluginContexts);
        }

        for(var i = 0; i < result.length; i++) {


            var r = result[i];

            if (r.data && !r.error && r.method.name === 'getLink' || r.method.name === 'getLinks' || r.method.name === 'prepareLink') {

                var links;

                if (r.method.name === 'prepareLink') {
                    links = r.data && r.data.addLink;
                } else {
                    links = r.data;
                }

                if (!links) {
                    continue;
                }

                if (!(links instanceof Array)) {
                    links = [links];
                }

                links = links.filter(Boolean);

                for(var j = 0; j < links.length; j++) {
                    var link = links[j];
                    allResults.links.push(link);
                    runPostPlugins(link, r, usedMethods, context, pluginsContexts, iterationPluginContexts, options, asyncMethodCb);
                }
            }
        }

        if (hasData) {
            runPostPluginsIterationCall('finishIteration', iterationPluginContexts);
        }

        return hasNewData;
    }

    function useMessage(allResults, item) {
        var message = item.message;
        if (message && typeof message === 'string') {
            allResults.messages.push(message)
        }
    }

    function isEmpty(obj) {
        for (var key in obj) {
            return false;
        }
        return true;
    }

    function resultsHasDomainData(requiredPlugins, allData) {

        var hasDomainData = false;

        // Mark required plugin without methods as it is have data.
        for(var i = 0; i < requiredPlugins.length && !hasDomainData; i++) {
            var plugin = requiredPlugins[i];

            // TODO: Optimize?
            if (isEmpty(plugin.methods)) {
                hasDomainData = true;
            }
        }

        // Check if some domain plugin returned some links (any data from `getLinks`, including `message`) without runtime or callback error.
        // Also check if `getData` returned `message`.
        // Also check if `getData` returned something, and no `getLink` method in plugin.
        for(var i = 0; i < allData.length && !hasDomainData; i++) {
            var r = allData[i];
            var plugin = plugins[r.method.pluginId];
            if (plugin.domain && r.data && !r.error) {

                var hasGetLinkMethod = plugin.methods.getLink || plugin.methods.getLinks;
                var getLinkMethodUsed = r.method.name === 'getLink' || r.method.name === 'getLinks';
                var getDataMethodUsed = isGetDataMethod(r.method.name);

                if ((hasGetLinkMethod && getLinkMethodUsed)                     // `getLink` returned something.
                    || (getDataMethodUsed && r.data.message)                    // `getData` returned `message`.
                    || (!hasGetLinkMethod && getDataMethodUsed)                 // `getData` returned something, but no `getLink` in plugin.
                    || (!hasGetLinkMethod && r.method.name === 'getMeta')) {    // `getMeta` returned something, but no `getLink` in plugin.
                    hasDomainData = true;
                }
            } else if (r.error && (r.error[SYS_ERRORS.fallback] === '*' || r.error[SYS_ERRORS.fallback] === 'generic')) {
                // Always return `false` on fallback error.
                return false;
            }
        }

        return hasDomainData;
    }

    const BIG_CONTEXT = ['readability', '$fulltext', 'decode', 'cheerio', 'head'];

    function prepareResultData(uri, result, options) {

        function getSourcesParams(_sources, _sources_params, method_name) {
            for(var key in _sources) {
                var pluginIds = _sources[key];
                if (!Array.isArray(pluginIds)) {
                    pluginIds = [pluginIds];
                }

                var mergedParams = [];

                for(var i = 0; i < pluginIds.length; i++) {
                    var plugin = plugins[pluginIds[i]];
                    var params = plugin.methods[method_name];

                    if (!params && method_name === 'getVars' && CONFIG.GET_VARS_METHODS) {
                        // Var may come from an aliased getVars method, e.g. `getContent` -> `content`.
                        var aliasMethod = Object.keys(CONFIG.GET_VARS_METHODS).find(m => CONFIG.GET_VARS_METHODS[m] === key);
                        if (aliasMethod) {
                            params = plugin.methods[aliasMethod];
                        }
                    }

                    if (params && params.filter) {
                        mergedParams = mergedParams.concat(params.filter(param => param in result._debug.data));
                    }
                }

                if (mergedParams.length) {
                    _sources_params[key] = [...new Set(mergedParams)];
                }
            }
        }

        if (options.debug_sources) {
            result._debug = {
                data: {},
                meta_sources: {},
                vars_sources: {},

                redirects: options._redirectsInfo || [],
                time: options?.totalTimer()
            };

            result.allData.forEach(function(d) {
                if (d.data && isGetDataMethod(d.method.name)) {
                    var plugin = plugins[d.method.pluginId];
                    if (plugin.listed) {
                        for(var key in d.data) {
                            if (typeof plugin.listed === 'boolean' 
                                // listed is string with specific key, or array of string keys.
                                || (typeof plugin.listed === 'string' && plugin.listed === key)
                                || (Array.isArray(plugin.listed) && plugin.listed.includes(key))) {
                                result._debug.data[key] = d.data[key];
                            }
                        }
                    }
                }
            });

            getSourcesParams(result.meta._sources, result._debug.meta_sources, 'getMeta');
            getSourcesParams(result.vars._sources, result._debug.vars_sources, 'getVars');
        }

        if (!options.debug) {
            // TODO: deep clean?
            delete result.h2;
            delete result.allData;
        
            delete result.meta._sources;
            delete result.vars._sources;
        }

        if (Object.keys(result.vars).length === 0) {
            delete result.vars;
        }

        var links = result.links;

        // Remove canonical links.
        // Remove _meta data.
        var canonical = result.meta.canonical;
        if (canonical && canonical instanceof Array) {
            canonical = canonical[0];
        }

        if (result.meta.title === result.meta.description) {
            delete result.meta.description;
        }

        for(var i = 0; i < links.length;) {
            var link = links[i];

            // Remove canonical links.
            if (typeof canonical === 'string' && link.href && typeof link.href === 'string' 
                && link.rel && link.rel.indexOf(CONFIG.R.file) === -1 
                && link.rel.indexOf(CONFIG.R.iframely) === -1 && link.rel.indexOf(CONFIG.R.oembed) == -1 
                && !/\/embed\//i.test(canonical)) {

                // Remove trailing `/`` from url.

                var link1 = link.href.replace(/\/+$/, '');
                var link2 = canonical.replace(/\/+$/, '');
                var link3 = link._uri?.replace(/\/+$/, '');

                if (link1 === link2) {
                    link.error = "Canonical link is removed unless explicitly allowed";
                } else if (link3 === link2) {
                    link.error = "Link redirected to the canonical";
                }
            }

            if (!link.type && !link.error) {
                // Type can be loaded by async validator.
                // In case of timeout type will be empty.
                link.error = 'Link "type" required';
            }

            // Remove links with error.
            if (link.error) {
                links.splice(i, 1);
            } else {

                if (link.type && link.type.indexOf('video/') === 0) {
                    var autoplayIdx = link.rel.indexOf(CONFIG.R.autoplay);
                    if (autoplayIdx > -1) {
                        link.rel.splice(autoplayIdx, 1);
                    }
                }

                if (!result.meta.medium || result.meta.medium === 'link') {
                    if (link.rel.indexOf(CONFIG.R.player) > -1) {
                        if (link.rel.indexOf(CONFIG.R.audio) > -1) {
                            result.meta.medium = CONFIG.R.audio;
                        } else if (link.rel.indexOf(CONFIG.R.slideshow) > -1) {
                            result.meta.medium = CONFIG.R.slideshow;
                        } else if (link.rel.indexOf(CONFIG.R.playlist) > -1) {
                            result.meta.medium = CONFIG.R.playlist;
                        } else if (link.rel.indexOf(CONFIG.R.gifv) > -1) {
                            result.meta.medium = CONFIG.R.gifv; 
                        } else if (link.rel.indexOf('3d') > -1) {
                            result.meta.medium = '3d';
                        } else {
                            result.meta.medium = 'video';
                        }
                    } else if (link.rel.indexOf('3d') > -1) {
                        result.meta.medium = '3d';
                    } else if (link.rel.indexOf(CONFIG.R.image) > -1) {
                        result.meta.medium = CONFIG.R.image;
                    } else if (link.rel.indexOf(CONFIG.R.file) > -1) {
                        result.meta.medium = CONFIG.R.file;
                    }
                }

                if (options.debug) {
                    link.sourceId = i;
                }

                if ('_imageMeta' in link || '_imageStatus' in link || '_uri' in link) {

                    var newLink;
                    if (options.debug) {
                        newLink = Object.assign({}, link);
                    } else {
                        newLink = link;
                    }

                    delete newLink._imageMeta;
                    delete newLink._imageStatus;
                    delete newLink._uri;
                    links[i] = newLink;
                }

                i++;
            }

            // Get message from plugin link.
            if (!link.error || link.error && link.message && Object.keys(link).length == 2) {
                useMessage(result, link);
            }
        }

        if (result.meta.medium === 'link' && links.some(
            (l) => {
                return l.rel && (
                    l.rel.indexOf(CONFIG.R.thumbnail) > -1
                        && link.width && link.height && !(link.width / link.height > 4)
                    || l.rel.indexOf(CONFIG.R.app) > -1);
            }
        )) {
            delete result.meta.medium;
        }

        // Sort links.
        sortLinks(links);

        // Clenaup `allData` from data which can't be stringified.
        // `allData` available only for debug mode.
        var allData = result.allData;
        if (allData) {
            for(var i = 0; i < allData.length; i++) {
                var r = allData[i];
                for(var key in r.data) {
                    if (r.data[key]) {
                        if (r.data[key].abortController || BIG_CONTEXT.indexOf(key) > -1) {
                            r.data[key] = 'BIG_CONTEXT';
                        } else {
                            try {
                                // Find circular data by error.
                                JSON.stringify(r.data[key])
                            } catch(ex) {
                                log(`Can't stringify data key="${key}" error=${ex.message}`);
                                r.data[key] = 'BIG_CONTEXT';
                            }
                        }
                    }
                }
            }
        }

        if (options.debug && options.totalTimer) {
            result.time = {
                total: options.totalTimer()
            }
        }

        if (result.messages.length === 0) {
            delete result.messages;
        }

        if (options.returnProviderOptionsUsage && options._usedProviderOptions) {
            result.vary = options._usedProviderOptions;
            result.vary.sort && result.vary.sort();
        }

        if (options.returnFetchUsage) {
            result.fetches = options._fetches;
        }
    }

    export function sortLinks(links) {

        // Sort links in order of REL according to CONFIG.REL_GROUPS.
        function getRelIndex(rel) {
            var rels = intersection(rel, CONFIG.REL_GROUPS);
            var gr = CONFIG.REL_GROUPS.length + 1;
            if (rels.length > 0) {
                for(var i = 0; i < rels.length; i++) {
                    // Find smallest index.
                    var idx = CONFIG.REL_GROUPS.indexOf(rels[i]);
                    if (idx < gr) {
                        gr = idx;
                    }
                }
            }
            return gr;
        }
        links.sort(function(l1, l2) {

            var groupDiff = getRelIndex(l1.rel) - getRelIndex(l2.rel);

            if (groupDiff !== 0) {
                return groupDiff;
            }

            var iframely1 = l1.rel.indexOf(CONFIG.R.iframely) > -1 ? 0 : 1;
            var iframely2 = l2.rel.indexOf(CONFIG.R.iframely) > -1 ? 0 : 1;

            if (iframely1 !== iframely2) {
                return iframely1 - iframely2;
            }

            var m1 = l1.media;
            var m2 = l2.media;
            if (m1 && m2) {

                if (m1.width && m2.width) {
                    // Bigger first.
                    return m2.width - m1.width;

                } else if (m1['aspect-ratio'] && !m2['aspect-ratio']) {
                    // Has aspect - first.
                    return -1;

                } else if (!m1['aspect-ratio'] && m2['aspect-ratio']) {
                    // Has aspect - first.
                    return 1;

                } else if (m1.width && !m2.width) {
                    // Has width - first.
                    return -1;

                } else if (!m1.width && m2.width) {
                    // Has width - first.
                    return 1;
                }

            } else if (m1 && !m2) {
                // Has media - first.
                return -1;

            } else if (!m1 && m2) {
                // Has media - first.
                return 1;
            }

            return 0;
        });
    };

    var SYS_ERRORS = {
        redirect: 'redirect',
        responseStatusCode: 'responseStatusCode',
        responseError: 'responseError',
        iframelyResponseError: 'iframelyResponseError',
        timeout: 'timeout',
        fallback: 'fallback',
        retry: 'retry'        // Make same iframely call with different options.
    };

    function findRedirectError(result) {
        if (result) {
            for(var i = 0; i < result.length; i++) {
                var r = result[i];
                var redirect = r.error && r.error[SYS_ERRORS.redirect];
                if (typeof redirect === "string") {
                    log('   -- plugin redirect (by "' + r.method.pluginId + '")', redirect, r.error.status);
                    return {
                        url: redirect,
                        status: r.error.status
                    };
                } else if (redirect && typeof redirect !== "string") {
                    log('   -- skip plugin redirect, not string (by "' + r.method.pluginId + '")', redirect);
                }
            }
        }
    }

    function findRetryError(result) {
        if (result) {
            for(var i = 0; i < result.length; i++) {
                var r = result[i];
                var retry = r.error && r.error[SYS_ERRORS.retry];
                if (typeof retry === "object") {
                    log('   -- plugin retry (by "' + r.method.pluginId + '")');
                    return retry;
                } else if (retry && typeof retry !== "object") {
                    log('   -- skip plugin retry, not object (by "' + r.method.pluginId + '")', retry);
                }
            }
        }
    }

    function findResponseError(result, uri) {
        if (result) {
            for(var i = 0; i < result.length; i++) {
                var r = result[i];

                if (r.error) {

                    var responseError = r.error[SYS_ERRORS.iframelyResponseError]
                        || r.error[SYS_ERRORS.responseError]
                        || r.error[SYS_ERRORS.responseStatusCode]
                        || (r.error === SYS_ERRORS.timeout && r.error);

                    if (responseError) {

                        var errorForLog = r.error;

                        if (r.error[SYS_ERRORS.responseError] && responseError.message) {
                            // Message logic:
                            // error.message - if error is Error() class.
                            // error - if error is responseCode (from oembedError).
                            errorForLog = {
                                [SYS_ERRORS.responseError]: responseError.message
                            };
                        }

                        if (r.error[SYS_ERRORS.iframelyResponseError]) {

                            if (typeof responseError === 'number' || typeof responseError === 'string') {

                                /*
                                Convert:

                                iframelyResponseError: 404

                                to:

                                iframelyResponseError: {
                                    code: 'iframely.http.404',
                                    status: 404
                                }
                                */

                                responseError = {
                                    code: CONFIG.IFRAMELY_HTTP_CODE_PREFIX + responseError,
                                    status: responseError
                                };

                            } else {

                                if (Object.keys(responseError).some(k => !CONFIG.IFRAMELY_ERROR_ATTRIBUTES.includes(k))) {
                                    log('   -- plugin iframelyResponseError has unsupported attribute:', {plugin: r.method.pluginId, responseError, uri: uri});
                                }

                                // Do not mutate the plugin's own error object.
                                responseError = {...responseError};

                                if (!responseError.code || typeof responseError.code !== 'string') {

                                    if (responseError.status) {

                                        /*
                                        Convert:

                                        iframelyResponseError: {
                                            status: 404,
                                            detail: 'custom'
                                        }

                                        to:

                                        iframelyResponseError: {
                                            code: 'iframely.http.404',
                                            status: 404,
                                            detail: 'custom'
                                        }
                                        */
                                        
                                        responseError.code = CONFIG.IFRAMELY_HTTP_CODE_PREFIX + responseError.status
                                    } else {
                                        log('   -- plugin iframelyResponseError has no string code:', {plugin: r.method.pluginId, responseError, uri: uri});
                                    }
                                }
                            }

                            // Make `IframelyError` explicit to detect.
                            responseError = {
                                iframelyError: responseError
                            };
                        }
    
                        log('   -- plugin response:', JSON.stringify({plugin: r.method.pluginId, error: errorForLog, uri: uri}));

                        return responseError;
                    }
                }
            }
        }
    }

    function searchParamInObj(start, bits, obj) {

        if (start === bits.length) {
            return obj;
        }

        if (!obj || !obj.hasOwnProperty) {
            return;
        }

        var path = bits[start];
        while(!obj.hasOwnProperty(path) && start < (bits.length - 1)) {
            start++;
            path += '.' + bits[start];
        }

        if (obj.hasOwnProperty(path)) {
            return searchParamInObj(start + 1, bits, obj[path]);
        } else {
            return;
        }
    }


    function getQueryOptionsFromEntries(queryEntries) {
        const _RE = /^_.+/;
        /*
        Convert '?_option=value' to 
        {
            option: value
        }
        */
        var result = {};

        queryEntries.forEach((value, key) => {
            if (key.length > 1 && _RE.test(key)) {
                value = normalizeQueryOptionValue(value);
                var realKey = key.substr(1);
                result[realKey] = value;
            }
        });

        return result;
    }

    function getQueryOptionsFromUrl(url) {
        try {
            return getQueryOptionsFromEntries(new URL(url).searchParams);
        } catch(ex) {
            console.log('Error parsing url', url);
            return {};
        }
    }

    function generateRegisterFetchFunc(url, options) {
        if (options.returnFetchUsage) {
            options._fetches = options._fetches || [];
        }

        options.registerFetch = function(data) {
            if (options.returnFetchUsage) {
                options._fetches.push(data);
            }
        };
        options.registerFetchError = function(data) {
            if (options.returnFetchUsage) {

                var fetch_data = {...data};

                if (!data.error && !data.status_code) {
                    console.warn('No error param in registerFetchError data', data);
                } else if (data.error) {
                    if (typeof data.error === 'string') {
                        fetch_data.error_code = data.error
                    } else {

                        // Convert runtime `error` to `error_code` and `error_message`.
                        if (data.error.code) {
                            fetch_data.error_code = data.error.code;
                        } else if (data.error.name) {
                            fetch_data.error_code = data.error.name;
                        }
                        
                        if (data.error.message) {
                            fetch_data.error_message = data.error.message;
                        }
                        
                        if (!data.error.code && !data.error.message) {
                            fetch_data.error_message = '' + data.error;
                        }
                    }
                }

                fetch_data.error = true;

                // Remove same start fetch record by `source` and `url` only.
                options._fetches = options._fetches.filter(function(item) {
                    return !(Object.keys(item).length === 2
                        && item.source === data.source
                        && item.url === data.url);
                });

                options._fetches.push(fetch_data);
            }
        };
    }

    function generateProviderOptionsFunc(url, options) {
        if (options.returnProviderOptionsUsage) {
            options._usedProviderOptions = options._usedProviderOptions || [];
        }

        function registerProviderOptionsUsage(path) {
            if (options.returnProviderOptionsUsage) {

                if (/^app\./.test(path)) {
                    return;
                }

                if (options._usedProviderOptions.indexOf(path) === -1) {
                    options._usedProviderOptions.push(path);
                }
            }
        }

        if (options.redirectsHistory && options.redirectsHistory.length) {
            // Ger url params from first url from redirect history.
            url = options.redirectsHistory[0];
        }

        const urlOptions = getQueryOptionsFromUrl(url);        

        options.getProviderOptions = function(path, defaultValue) {
            registerProviderOptionsUsage(path);

            var bits = path.split('.');

            var value = searchParamInObj(0, bits, options.providerOptions);

            if (Array.isArray(value)) {

                // ok.

            } else if (typeof value === 'object') {

                // Result is object. Extend default settings with custom settings.
                var valueDefault = searchParamInObj(0, bits, CONFIG.providerOptions);
                value = Object.assign({}, valueDefault, value);

            } else if (typeof value === 'undefined') {

                // Custom setting is undefined, get default.
                value = searchParamInObj(0, bits, CONFIG.providerOptions);
            }

            return typeof value !== 'undefined' ? value : defaultValue;
        };

        options.getRequestOptions = function(path, defaultValue) {
            var providerOptionsValue;
            const alternatePath = path.replace(/^[^.]+\./, '_');
            const alternatePathForUrlOptions = alternatePath.replace(/^_/, '');

            registerProviderOptionsUsage(path);
            registerProviderOptionsUsage(alternatePath);

            var urlOptionValue = urlOptions && urlOptions[alternatePathForUrlOptions];
            if (typeof urlOptionValue !== 'undefined' && !options.getProviderOptions('app.disable_url_options', false)) {
                // Url options has more priority then `CONFIG` value from `getProviderOptions`.
                providerOptionsValue = urlOptionValue;
            } else {
                providerOptionsValue = options.getProviderOptions(path, defaultValue);
            }

            // `_key` has top priority.
            var value = options.getProviderOptions(alternatePath, providerOptionsValue);

            if (
                 typeof defaultValue !== "undefined"
                 && typeof value !== typeof defaultValue
            ) {
                // Type mismatch fallback.
                if (typeof defaultValue === "string") {
                    return "" + value;
                } else {
                    return providerOptionsValue;
                }
            }
            return value;
        };

        options.getDomainOptions = function(path, defaultValue) {
            /*
            p1. providerOptions:    {_: {prerender: true}} -> from api get params
            p2. link url:           "https://domain.com/path?_prerender=true" -> urlOptions={prerender: true}
            p3. domainOptions:      {robot: {prerender: true}}
            */

            const bits = path.split('.');

            const alternatePath = path.replace(/^[^.]+\./, '_');    // "robot.prerender" -> "_prerender"
            
            // p1.
            var value = options.getProviderOptions(alternatePath);
            if (typeof value === 'undefined') {
                if (!options.getProviderOptions('app.disable_url_options', false)) {
                    const alternatePathForUrlOptions = alternatePath.replace(/^_/, '');
                    // p2.
                    value = urlOptions && urlOptions[alternatePathForUrlOptions];
                }
                if (typeof value === 'undefined') {
                    // p3.
                    value = searchParamInObj(0, bits, options.domainOptions);
                }
            }

            // Read from CONFIG.
            if (typeof value === 'undefined' && CONFIG.domainOptions) {
                value = searchParamInObj(0, bits, CONFIG.domainOptions);
            }

            if (
                 typeof defaultValue !== "undefined"
                 && typeof value !== typeof defaultValue
            ) {
                // Type mismatch fallback.
                if (typeof defaultValue === "string") {
                    return "" + value;
                } else {
                    return defaultValue;
                }
            }            

            return typeof value !== 'undefined' ? value : defaultValue;
        };

        options.digitize = function(params) {
            return Object.keys(params).reduce((acc, k) => {
                acc[k] = typeof params[k] === 'boolean' ? (params[k] ? 1 : 0) : params[k];
                return acc;
            }, {});
        }
    }

    /*
    * Compare `options.v` with `version` segment-wise (e.g. '1.3', '2.7').
    * Missing or invalid `options.v` is treated as legacy (< any version).
    * Covers: v < 1.3 (legacy), 1.3 <= v < 2.7, v >= 2.7.
    * */
    var VERSION_RE = /^\d+(\.\d+)*$/;

    function parseVersion(v) {
        if (typeof v !== 'string' || !VERSION_RE.test(v)) {
            return null;
        }
        return v.split('.').map(Number);
    }

    function apiVersionAtLeast(options, version) {
        var a = parseVersion(options?.v);
        var b = parseVersion(version);
        if (!a || !b) {
            return false;
        }
        var len = Math.max(a.length, b.length);
        for (var i = 0; i < len; i++) {
            var x = a[i] || 0;
            var y = b[i] || 0;
            if (x !== y) {
                return x > y;
            }
        }
        return true;
    }

    function callbackWithErrorCode(code, options, cb) {
        var newApi = apiVersionAtLeast(options, '1.3');
        if (newApi) {
            return cb({code: code});
        } else {
            return cb(code);
        }
    }

    /*
    * Run plugins to collect all possible data.
    * */
    export function run(uri, options, cb) {

        if (typeof options === 'function') {
            cb = options;
            options = {};
        }

        // Store original to run on retry.
        var originalOptions = {...options};

        // `withCache` state of this run (withCache.js). Own object: nested runs get a copy of `options`.
        var withCacheStates = options._withCache = {};

        var initialCallback = cb;
        var fallbackInfo;

        // Wrap initial callback.
        cb = function(error, data) {
            initialCallback(error, data);

            // Write the meta record with `withCache` results, once per request.
            writeMetaRecords(withCacheStates, options);

            // Fallback notification.
            if (fallbackInfo && options.events && options.events.emit) {
                process.nextTick(function() {
                    options.events.emit('fallback-from-domain-to-generic', {
                        error: error,
                        data: data,
                        usedDomainsList: fallbackInfo.usedDomainsList, 
                        uri: fallbackInfo.uri
                    });
                });
            }
        };

        if ('disableCache' in options) {
            console.warn('Using options.disableCache in iframely.run() is deprecated. Use options.refresh instead.')
            options.refresh = options.disableCache;
        }

        generateProviderOptionsFunc(uri, options);

        generateRegisterFetchFunc(uri, options);

        if (utils.isBlocked(uri, options, cb)) {
            if (apiVersionAtLeast(options, '1.3')) {
                cb({
                    code: 'http error',
                    responseCode: 417,
                    messages: ['This domain is ignored based on your settings.']
                });
            } else {
                cb(417);
            }
            return;
        }

        if (options.redirectsCount && options.redirectsCount > (options.maxRedirects || CONFIG.MAX_REDIRECTS)) {
            callbackWithErrorCode('redirect loop', options, cb);
            return;
        }

        if (options.retriesCount && options.retriesCount > (options.maxRedirects || CONFIG.MAX_REDIRECTS)) {
            callbackWithErrorCode('retry loop', options, cb);
            return;
        }

        // Remove default :443 and :80 from uri.
        uri = uri
            .replace(/^(http:\/\/[^\/]+):80(?!\d)/, '$1')
            .replace(/^(https:\/\/[^\/]+):443(?!\d)/, '$1');

        // Mark initial context params as used.
        var usedParams = {
            title: true,
            url: true,
            cb: true,
            options: true,
            request: true,
            whitelistRecord: true
        };
        for(var key in utilsModules) {
            usedParams[key] = true;
        }

        // protocol://domain/path
        // protocol://domain?params
        var domain = uri.split(/[\/\?]/)[2];   

        if (!domain) {
            callbackWithErrorCode('invalid url', options, cb);
            return;
        }

        uri = uri.replace(domain, domain.toLowerCase());

        var pluginsSet = getPluginsSet(uri, options, usedParams);

        if ((options.debug || options.debug_sources) && !options.totalTimer) {
            options.totalTimer = utils.createTimer();
        }

        function requestWrapperWithParams(options_from_plugin, callback) {
            // Override 'refresh' only if present from caller and not present in plugin.
            if (!('refresh' in options_from_plugin) && ('refresh' in options)) {
                options_from_plugin.refresh = options.refresh;
            }

            requestWrapper(options_from_plugin, options, callback);
        }

        // Initial context.
        var context = {
            url: uri,
            cb: true,
            options: options,
            request: requestWrapperWithParams,
            iframelyRun: run
        };

        // Copy utils modules.
        for(var key in utilsModules) {
            context[key] = utilsModules[key];
        }

        var requiredPlugins = pluginsSet.initialPlugins,
            pluginsUrlMatches = pluginsSet.pluginsUrlMatches,
            usedDomains = pluginsSet.usedDomains,
            isDomainPluginsMode = pluginsSet.isDomainPluginsMode,

            getVarsInfo = {},

            pluginsContexts = {},

            allResults = {
                meta: {},
                links: [],
                vars: {},
                messages: [],
                allData: []
            },
            usedMethods = {},

            aborted = false,

            appendDataParams = function(result) {
                if (options.dataParams) {
                    for(var i = 0; i < options.dataParams.length; i++) {
                        var param = options.dataParams[i];
                        var value = context[param];
                        if (value) {
                            var e = result.data = allResults.data || {};
                            e[param] = value;
                        }
                    }
                }
            },

            abortCurrentRequest = function() {
                if (context.htmlparser && context.htmlparser.abortController) {
                    context.htmlparser.abortController.abort();
                }
            },

            finish = function() {

                abortCurrentRequest();

                // Prepare data.
                prepareResultData(uri, allResults, options);

                if (context.safe_html) {
                    allResults.safe_html = context.safe_html;
                }

                if (options.forceParams) {
                    for(var i = 0; i < options.forceParams.length; i++) {
                        var param = options.forceParams[i];
                        var value = context[param];
                        if (value) {
                            var c = allResults.context = allResults.context || {};
                            c[param] = value;
                        }
                    }
                }

                appendDataParams(allResults);

                if (options.whitelist) {
                    allResults.whitelist = options.getWhitelistRecord && options.getWhitelistRecord(uri, {disableWildcard: true});
                }

                if (options.fetchParam) {
                    callbackWithErrorCode('param not found', options, cb);
                } else {
                    cb(null, allResults);
                }

                utils.sendLogToWhitelist(uri, context);
            },

            // Recursive callback to continue run available plugins
            asyncMethodCb = function(error, result) {

                if (aborted) {
                    return;
                }

                //if (result) {
                //    console.log(' - call result:', error, result && result.map(function(r) {return r.method.pluginId;}).join(', '));
                //}

                getResultErrorMessages(result, allResults);

                // Find redirect command.
                var redirect_data = findRedirectError(result);
                if (redirect_data && redirect_data.url) {
                    abortCurrentRequest();
                    if (!redirect_data.url.match(/^https?:\/\//)) {
                        redirect_data.url = urlLib.resolve(uri, redirect_data.url);
                    }
                    options.redirectsCount = (options.redirectsCount || 0) + 1;
                    options.redirectsHistory = options.redirectsHistory || [];
                    options.redirectsHistory.push(uri);

                    if (options.debug_sources) {
                        options._redirectsInfo = options._redirectsInfo || [];
                        options._redirectsInfo.push(redirect_data);
                    }

                    run(redirect_data.url, options, cb);
                    aborted = true;
                    return;
                }

                // Find retry command.
                var retry_data = findRetryError(result);
                if (retry_data 
                    && options.retriesCount
                    // Prerender not changed
                    && !!options.prerender === !!retry_data.prerender
                    // User agent not changed
                    && options.user_agent == retry_data.user_agent) {
                    log('   -- ignore recursive prerender retry');
                } else if (retry_data) {
                    abortCurrentRequest();
                    var retryOptions = Object.assign({}, originalOptions, retry_data);
                    retryOptions.retriesCount = (retryOptions.retriesCount || 0) + 1;
                    retryOptions.refresh = true;
                    run(uri, retryOptions, cb);
                    aborted = true;
                    return;
                }

                // Gather results.
                // Run before `responseError` to collect data and send in error.
                var hasNewData = useResult(usedMethods, context, pluginsContexts, allResults, result, options, asyncMethodCb);

                // Abort on error response code.
                var responseError = findResponseError(result, uri);
                if (responseError) {
                    abortCurrentRequest();
                    aborted = true;

                    if (apiVersionAtLeast(options, '1.3')) {

                        var error = {};
                        var iframelyError;
                        var iframelyErrorDetailAsMessage;

                        if (iframelyError = responseError.iframelyError) {

                            if (apiVersionAtLeast(options, '2.7')) {
                                // Explicitly return `IframelyError`.
                                error.iframelyError = iframelyError;
                            } else {
                                // Backward compatibility.
                                error.code = 'http error';
                                error.responseCode = utils.getIframelyErrorShortCode(responseError);
                                // Get error detail as message fallback.
                                iframelyErrorDetailAsMessage = iframelyError.detail;
                            }

                        } else  if (responseError === SYS_ERRORS.timeout) {
                            
                            // Iframely plugin timeout should not be http error.
                            error.code = SYS_ERRORS.timeout;
                        
                        } else if (responseError.code && responseError.message) {

                            // `responseError` is `Error() class`, like runtime error, not code.
                            error.code = 'request error';
                            error.error = responseError;

                        // Other cases - expect some code.
                        } else {
                            error.code = 'http error';
                            error.responseCode = responseError;
                        }

                        if (allResults.messages.length) {
                            error.messages = allResults.messages;
                        }

                        if (iframelyErrorDetailAsMessage) {
                            if (error.messages?.length) {
                                error.messages.push(iframelyErrorDetailAsMessage);
                            } else {
                                error.messages = [iframelyErrorDetailAsMessage];
                            }
                        }

                        appendDataParams(error);

                        if (options.returnFetchUsage) {
                            error.fetches = options._fetches;
                        }

                        return cb(error);

                    } else {
                        return cb(responseError);
                    }
                }

                if (options.fetchParam && options.fetchParam in context) {
                    abortCurrentRequest();
                    cb(null, context[options.fetchParam]);
                    aborted = true;
                    return;
                }

                // Run all available plugins again with new data.
                var hasRuns = 0;
                var runOpts = {
                    requiredPlugins, 
                    context, 
                    pluginsUrlMatches, 
                    usedMethods, 
                    usedParams, 
                    usedDomains,
                    getVarsInfo, 
                    options, 
                    asyncMethodCb
                };
                if (hasNewData || error === 'initial' || error === 'lastIteration') {
                    hasRuns = runPluginsIteration(runOpts);
                }

                if (hasRuns === 0) {

                    // If no available methods found - check if some async methods still running.
                    for(var pluginId in usedMethods) {
                        var pluginMethods = usedMethods[pluginId];
                        for(var method in pluginMethods) {
                            var runs = pluginMethods[method];
                            if (runs) {
                                return;
                            }
                        }
                    }

                    if (getVarsInfo.pendingMethods) {
                        // Make last iteration. All `getVars` arguments must be loaded at this moment.
                        getVarsInfo.pendingMethods = false;
                        getVarsInfo.lastIteration = true;
                        // Run last iteration.
                        return asyncMethodCb('lastIteration');
                    }

                    // If no data from domain plugins - try fallback to generic plugins.
                    if (!options.mixAllWithDomainPlugin && isDomainPluginsMode && !resultsHasDomainData(requiredPlugins, allResults.allData)) {

                        log('   -- fallback from domain to generic', usedDomains, uri);

                        if (options.skipFallbackNotification) {
                            delete options.skipFallbackNotification;
                        } else {
                            fallbackInfo = {
                                usedDomainsList: Object.keys(usedDomains),
                                uri: uri
                            };
                        }

                        // Reload pluginsSet selecting only generic.
                        pluginsSet = getPluginsSet(uri, Object.assign({}, options, {
                            useOnlyGenericPlugins: true
                        }), usedParams);
                        requiredPlugins = pluginsSet.initialPlugins;
                        pluginsUrlMatches = pluginsSet.pluginsUrlMatches;
                        usedDomains = pluginsSet.usedDomains; // Will be null.
                        isDomainPluginsMode = pluginsSet.isDomainPluginsMode;
                        getVarsInfo = {}; // Also reset to restart process.

                        // Recursive call with same context to prevent same data fetching.
                        hasRuns = runPluginsIteration({requiredPlugins, context, pluginsUrlMatches, usedMethods, usedParams, usedDomains, getVarsInfo, options, asyncMethodCb});

                        if (hasRuns === 0) {
                            finish();
                        }

                    } else {
                        // If no methods running - call finish callback.
                        finish();
                    }
                }
            };

        if (options.promoUri) {
            context.__promoUri = options.promoUri;
        }

        if (options.getWhitelistRecord) {
            var whitelistRecord = options.getWhitelistRecord(uri);
            if (whitelistRecord) {
                context.whitelistRecord = whitelistRecord;
            }
        }

        if (options.getDomainOptionsByUrl) {
            options.domainOptions = options.getDomainOptionsByUrl(uri);
        }

        // Reset `acceptHeaders` as empty array for each call.
        options.acceptHeaders = [];

        asyncMethodCb('initial');
    };

    export function getPluginData(uri, param, getWhitelistRecord, cb) {
        run(uri, {
            fetchParam: param,
            getWhitelistRecord: getWhitelistRecord
        }, cb);
    };

    export { getOembed };
