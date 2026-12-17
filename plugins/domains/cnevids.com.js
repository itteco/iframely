export default {

    re: [
        /^https?:\/\/player(?:\-backend)?\.cnevids\.com\/(?:embed\/[a-zA-Z0-9]+\/|iframe\/video\/|script\/video\/)([a-zA-Z0-9]{24})/i
    ],

    provides: 'cnevids',

    getMeta: function(cnevids) {
        return {
            title: cnevids.title,
            duration: cnevids.duration && parseInt(cnevids.duration),
            category: cnevids.categories?.[0],
            site: 'CNE Video'
        };
    },

    getLinks: function(urlMatch, cnevids) {

        const [w, h] = (cnevids.aspect_ratio || '16x9').split('x').map(Number);

        const links = [{
            html: `<script async src="https://player-backend.cnevids.com/script/video/${urlMatch[1]}.js"></script>`,
            rel: [CONFIG.R.player, CONFIG.R.iframely],
            'aspect-ratio': w && h ? w / h : 16 / 9
        }];

        if (cnevids.poster_frame) {
            links.push({
                href: cnevids.poster_frame.replace(/\/upload\/[^\/]+\/v(\d+)/i, '/upload/v$1'),
                type: CONFIG.T.image,
                rel: CONFIG.R.thumbnail
            });
        }

        return links;
    },

    getData: function(urlMatch, request, cb) {

        request({
            uri: `https://player.cnevids.com/embed-api.json?videoId=${urlMatch[1]}`,
            json: true,
            prepareResult: function(error, response, data, cb) {

                if (!error && data?.video) {
                    return cb(null, {
                        cnevids: data.video
                    });
                } else {
                    return cb(null, null);
                }
            }
        }, cb);
    },

    tests: [
        "https://player.cnevids.com/iframe/video/63e405dd0b117e23c330bedb",
        "https://player-backend.cnevids.com/script/video/6377b8ddd81a3833f0ece818.js"
    ]
};
