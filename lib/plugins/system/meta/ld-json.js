import log from '../../../../logging.js';
import * as utils from '../../../utils.js';

export function ldParser(result, decode, uri) {

    var ld = result["ld-json"];
    delete result["ld-json"];

    if (ld) {
        // The texts are in the page's charset.
        ld = Array.isArray(ld) ? ld.map(decode) : decode(ld);

        return utils.parseLDSource(ld, uri);
    }
};

export const notPlugin = true;