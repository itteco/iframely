export default {

    provides: '__promoUri',

    getData: function(cheerio) {

        // Standard embed: <script src="//player-backend.cnevids.com/script/video/ID.js">
        let id = cheerio('script[src*="cnevids.com/script/video/"]').attr('src')?.match(/\/script\/video\/([a-zA-Z0-9]{24})/)?.[1];

        if (!id) {
            // Some sites only keep the script url in page JSON, with escaped slashes.
            id = cheerio.html().match(/cnevids\.com(?:\/|\\u002F)script(?:\/|\\u002F)video(?:\/|\\u002F)([a-zA-Z0-9]{24})\.js/i)?.[1];
        }

        if (id) {
            return {
                __promoUri: `https://player.cnevids.com/script/video/${id}.js`
            };
        }
    }
};
