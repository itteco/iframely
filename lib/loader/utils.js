    import CONFIG from '../../config.loader.js';

    export const DEFAULT_PARAMS = [
        "url",
        "urlMatch",
        "cb",
        "options",
        "request",
        "whitelistRecord",
        "iframelyRun",

        // Copy from `core.js` `utilsModules`.
        "utils",
        "htmlUtils",
        "metaUtils",
        "oembedUtils",
        "plugins",
        "prepareLinkMedia",
        "log",
        "cache"
    ];

    export const POST_PLUGIN_DEFAULT_PARAMS = [
        "link",
        "pluginContext",
        "plugin",
        "templates",
        "iterationPluginContext"
    ];

    export const PLUGIN_FIELDS_TYPE_DICT = {
        "getLink": Function,
        "getLinks": Function,
        "getData": Function,
        "prepareLink": Function,
        "mixins": Array
    };

    export const PLUGIN_METHODS = [
        "getLink",
        "getLinks",
        "getData",
        // A `withCache` plugin's cached result (../withCache.js). Same as `getData` for core.
        "getCached",
        "getMeta",
        "getVars",
        "prepareLink"
    ];


    // Adds vars methods to PLUGIN_METHODS` as `getSignals`.
    CONFIG.GET_VARS_METHODS && Object.keys(CONFIG.GET_VARS_METHODS).forEach(methodName => {
        PLUGIN_METHODS.push(methodName);
    });

    export const PLUGIN_FIELDS = PLUGIN_METHODS.concat([
        "mixins"
    ]);
