/*
* Based on htmlparser2.CollectingHandler.
*
* Can send parsing events to multiple targets.
*
* A target added later gets the page from the start: the received chunks are parsed again for it,
* then it gets the live events. Keeping the raw chunks (strings, one byte per char) uses about
* the page size, where keeping every parsing event used about 4 times more.
*
* */

import { Parser } from 'htmlparser2';

export function CollectingHandlerForMutliTarget(cbsArray, parserOptions) {
    this._cbsArray = cbsArray || [];
    this._virtualCount = 0;
    this._parserOptions = parserOptions;
    this._parser = null;
    this._chunks = [];
    this._ended = false;
    this._writing = false;
    this._pending = [];
    // Targets added in the middle of a chunk: no live events until they're caught up.
    this._muted = new Set();
}

// Got from `export interface Handler {` (Parser.d.ts).
const EVENTS = [
    'onparserinit',
    'onreset',
    'onend',
    'onerror',
    'onclosetag',
    'onopentagname',
    'onattribute',
    'onopentag',
    'ontext',
    'oncomment',
    'oncdatastart',
    'oncdataend',
    'oncommentend',
    'onprocessinginstruction',
];

EVENTS.forEach(function(name) {
    CollectingHandlerForMutliTarget.prototype[name] = function() {
        let args = [name, ...arguments];
        this.callCb(args);
    };
});

CollectingHandlerForMutliTarget.prototype.onparserinit = function(parser) {
    // The main parser: given to targets as their parser, also for the ones added later.
    this._parser = parser;
    this.callCb(['onparserinit', parser]);
};

// Called by htmlparser.js with the response stream's chunks.
CollectingHandlerForMutliTarget.prototype.write = function(chunk) {
    this._chunks.push(chunk);
    this._run(() => this._parser.write(chunk));
};

CollectingHandlerForMutliTarget.prototype.end = function() {

    if (this._ended) {
        return;
    }

    this._ended = true;
    this._run(() => this._parser.end());
};

// A target added while the main parser is inside a chunk is caught up after that chunk,
// so it never gets events the main parser hasn't emitted yet.
CollectingHandlerForMutliTarget.prototype._run = function(fn) {

    this._writing = true;

    try {
        fn();
    } finally {
        this._writing = false;
    }

    const pending = this._pending;
    this._pending = [];

    pending.forEach((cbs) => this._emitEventsFor(cbs));
};

CollectingHandlerForMutliTarget.prototype.hasNoHandlers = function() {
    return this._cbsArray.length === 0 && this._virtualCount === 0;
};

CollectingHandlerForMutliTarget.prototype.addHandler = function(cbs) {
    const wasEmpty = this.hasNoHandlers();

    if (this._writing && !this._ended) {
        // Caught up and added after the current chunk.
        this._cbsArray.push(cbs);
        this._pending.push(cbs);
        this._muted.add(cbs);
    } else {
        this._emitEventsFor(cbs);
        this._cbsArray.push(cbs);
    }

    if (wasEmpty) {
        // Got first handler, resume stream.
        this.onFirstHandler();
    }
};

CollectingHandlerForMutliTarget.prototype.removeHandler = function(cbs) {
    var that = this;
    // Remove in next tick in case if event fired in handlers 'for' cycle to prevent index conflict.
    process.nextTick(function() {
        var idx = that._cbsArray.indexOf(cbs);
        if (idx > -1) {
            that._cbsArray.splice(idx, 1);
            if (that.hasNoHandlers()) {
                // No handlers, pause stream.
                that.onNoHandlers();
            }
        }
    });
};

CollectingHandlerForMutliTarget.prototype.addVirtualHandler = function() {
    const wasEmpty = this.hasNoHandlers();
    this._virtualCount++;
    if (wasEmpty) {
        this.onFirstHandler();
    }
};

CollectingHandlerForMutliTarget.prototype.removeVirtualHandler = function() {
    var that = this;
    process.nextTick(function() {
        if (that._virtualCount > 0) {
            that._virtualCount--;
            if (that.hasNoHandlers()) {
                that.onNoHandlers();
            }
        }
    });
};

CollectingHandlerForMutliTarget.prototype._onreset = function(cbs) {

    if (cbs) {

        if (cbs.onreset) {
            cbs.onreset();
        }

    } else {

        for(var i = 0, len = this._cbsArray.length; i < len; i++) {

            var cbs = this._cbsArray[i];

            if (cbs.onreset) {
                cbs.onreset();
            }
        }
    }
};

CollectingHandlerForMutliTarget.prototype.callCb = function(event, cbs) {

    function cb(cbs) {
        const name = event[0];
        if (cbs[name]) {
            cbs[name].apply(cbs, event.slice(1));
        }
    }

    if (cbs) {

        cb(cbs);

    } else {

        for (var i = 0, len = this._cbsArray.length; i < len; i++) {
            if (!this._muted.has(this._cbsArray[i])) {
                cb(this._cbsArray[i]);
            }
        }
    }

};

CollectingHandlerForMutliTarget.prototype.onreset = function() {
    this._chunks = [];
    this._ended = false;
    this._onreset();
};

// The request is done: drop the chunks and targets.
CollectingHandlerForMutliTarget.prototype.clear = function() {
    this._chunks = [];
    this._cbsArray = [];
    this._pending = [];
    this._muted.clear();
};

CollectingHandlerForMutliTarget.prototype.restartFor = function(cbs) {
    this._onreset(cbs);
    this._emitEventsFor(cbs);
};

// Gives `cbs` the page from the start: the chunks received so far are parsed again for it alone.
CollectingHandlerForMutliTarget.prototype._emitEventsFor = function(cbs) {

    // Live events wait until it's caught up.
    this._muted.delete(cbs);

    if (cbs.onparserinit && this._parser) {
        cbs.onparserinit(this._parser);
    }

    if (!this._chunks.length && !this._ended) {
        return;
    }

    // All events but `onparserinit`, which is the main parser's.
    const target = {};

    EVENTS.forEach(function(name) {
        if (name !== 'onparserinit' && cbs[name]) {
            target[name] = function() {
                return cbs[name].apply(cbs, arguments);
            };
        }
    });

    const parser = new Parser(target, this._parserOptions);

    for (var i = 0, len = this._chunks.length; i < len; i++) {
        parser.write(this._chunks[i]);
    }

    if (this._ended) {
        parser.end();
    }
};

export const notPlugin = true;
