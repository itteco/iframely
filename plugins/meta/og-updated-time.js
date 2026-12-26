export default {

    // The time of the last edit, not of the publication.
    // Use it only if no other plugin has a date.
    lowestPriority: true,

    getMeta: function(og) {

        return {
            date: og.updated_time
        };
    }
};
