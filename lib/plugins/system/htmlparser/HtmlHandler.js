export class HtmlHandler {

    constructor() {
        this.text = '';
        this._onEndCallbacks = [];
        this._ended = false;
    }

    onData(chunk) {
        // TODO: decode?
        this.text += chunk;
    }

    onEnd(callback) {
        if (typeof callback === 'function') {
            if (this._ended) {
                callback(this.text);
            } else {
                this._onEndCallbacks.push(callback);
            }
        }
    }

    end() {
        this._ended = true;
        for (const cb of this._onEndCallbacks) {
            cb(this.text);
        }
        this._onEndCallbacks = [];
    }

    attach(resp) {
        this._resp = resp;
        this._listeners = {
            data: chunk => this.onData(chunk),
            end: () => this.end(),
            // Finalize in case of error.
            error: () => this.end()
        };

        for (const event in this._listeners) {
            resp.on(event, this._listeners[event]);
        }

        return this;
    }

    detach() {

        if (this._resp) {
            for (const event in this._listeners) {
                this._resp.removeListener(event, this._listeners[event]);
            }
        }

        this._resp = null;
        this._onEndCallbacks = [];
        this.text = '';
    }
}

export const notPlugin = true;
