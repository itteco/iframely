export default {

    provides: [
        'schemaVideoObject', 
        'video_src'
    ],

    getData: function(ld, whitelistRecord, utils, url) {

        var json = utils.parseSchemaVideoObject(ld);

        if (json) {

            var video_src = json.embedUrl || json.contentUrl;

            var data = {
                schemaVideoObject: json
            };            

            if (video_src && typeof video_src === "string" 
                && whitelistRecord.isAllowed 
                && (whitelistRecord.isDefault || whitelistRecord.isAllowed('html-meta.embedURL') === undefined)
                && CONFIG.KNOWN_VIDEO_SOURCES.test(video_src)
                && !CONFIG.KNOWN_VIDEO_SOURCES.test(url)) {

                data.video_src = video_src;
            }
        
            return data;
        }
    }

    /*
    https://www.autonews.fr/actualite/nouvelle-alpine-a110s-notre-video-exclusive-sur-circuit-86133

    Movie:
    https://www.fandango.com/movie-trailer/x-men-days-of-future-past/159281?autoplay=true&mpxId=2458744940

    With <iframe>:
    https://matchtv.ru/programms/karpin/matchtvvideo_NI749522_clip_Kvinsi_Promes_poluchajet_priz_ot_Valerija_Karpina
    */
};
