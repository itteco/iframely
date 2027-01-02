// Cheerio of only the elements plugins select, without a DOM of the page. See lib/cheerioSelect.js.
// Like cheerio.js, it reads the page to the end when a plugin asks for `cheerioSelect`.

import { CheerioSelectHandler } from '../../cheerioSelect.js';

export default {

    // Not 'self': plugin ids are lowercased.
    provides: 'cheerioSelect',

    getData: function(htmlparser, cb) {

        const handler = new CheerioSelectHandler(function(error, cheerioSelect) {

            htmlparser.removeHandler(handler);

            if (error) {
                return cb(error);
            }

            cb(null, {
                cheerioSelect
            });
        });

        htmlparser.addHandler(handler);
    }
};
