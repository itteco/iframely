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
        const iu = cnevids.ad_unit ? `?iu=${cnevids.ad_unit}` : '';

        const links = [{
            html: `<script async src="https://player-backend.cnevids.com/script/video/${urlMatch[1]}.js${iu}"></script>`,
            type: CONFIG.T.text_html,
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
                        cnevids: {...data.video, ad_unit: data.playerConfig?.fallbackAdUnitPath}
                    });
                } else {
                    return cb(null, null);
                }
            }
        }, cb);
    },

    tests: [
        "https://player.cnevids.com/iframe/video/63e405dd0b117e23c330bedb",
        "https://player.cnevids.com/embed/5670377e94c05f43e9000000/51097beb8ef9aff9f5000008",
        "http://player-backend.cnevids.com/iframe/video/54c5640161646d294c080000"
    ]
};
