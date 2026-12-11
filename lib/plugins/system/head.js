import * as cheerio from 'cheerio';
import htmlparser2 from "htmlparser2";
var DomHandler = htmlparser2.DomHandler;

// Same as `cheerio`, but built only from the page <head>.
// Stops at </head>, the first <body> tag or the end of the document,
// so the page body is not loaded just for head selectors.

export default {

    provides: 'self',

    getData: function(htmlparser, cb) {

        var done = false;

        var domHandler = new DomHandler(function(error, dom) {

            if (error) {
                return cb(error);
            }

            cb(null, {
                head: cheerio.load(dom, {
                    // Same options as `cheerio.js`.
                    _useHtmlParser2: true,
                    decodeEntities: false
                })
            });
        });

        function finish() {
            if (!done) {
                done = true;
                htmlparser.removeHandler(headHandler);
                domHandler.onend();
            }
        }

        var headHandler = {
            onparserinit: function(parser) {
                if (!done) domHandler.onparserinit(parser);
            },
            onreset: function() {
                if (!done) domHandler.onreset();
            },
            onopentag: function(name, attributes) {
                if (done) return;
                if (name.toLowerCase() === 'body') {
                    return finish();
                }
                domHandler.onopentag(name, attributes);
            },
            onclosetag: function(name) {
                if (done) return;
                domHandler.onclosetag(name);
                if (name.toLowerCase() === 'head') {
                    finish();
                }
            },
            ontext: function(text) {
                if (!done) domHandler.ontext(text);
            },
            oncomment: function(text) {
                if (!done) domHandler.oncomment(text);
            },
            oncommentend: function() {
                if (!done) domHandler.oncommentend();
            },
            oncdatastart: function() {
                if (!done) domHandler.oncdatastart();
            },
            oncdataend: function() {
                if (!done) domHandler.oncdataend();
            },
            onprocessinginstruction: function(name, data) {
                if (!done) domHandler.onprocessinginstruction(name, data);
            },
            onerror: function(error) {
                if (!done) {
                    done = true;
                    htmlparser.removeHandler(headHandler);
                    domHandler.onerror(error);
                }
            },
            onend: finish
        };

        htmlparser.addHandler(headHandler);
    }
};
