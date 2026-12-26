export default {

    getMeta: function(og) {

        if (og.article) {
            return {
                date: og.article.published_time || og.article.modified_time
            };
        } else if (og.video && og.video.release_date) {
            return {
                date: og.video.release_date
            };  
        }
    }
};