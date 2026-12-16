import { assert } from 'chai';
import * as utils from '../lib/utils.js';

describe('unifyDuration', function() {
    it('parses ISO-8601 durations into whole seconds', function() {
        assert.strictEqual(utils.unifyDuration('PT1H'), 3600);
        assert.strictEqual(utils.unifyDuration('PT1H2M3S'), 3723);
        assert.strictEqual(utils.unifyDuration('PT4M13S'), 253);
        assert.strictEqual(utils.unifyDuration('P1D'), 86400);
    });

    it('returns null for zero durations', function() {
        assert.isNull(utils.unifyDuration('PT0S'));
        assert.isNull(utils.unifyDuration('0'));
    });

    it('parses plain numeric strings as seconds', function() {
        assert.strictEqual(utils.unifyDuration('90'), 90);
        assert.strictEqual(utils.unifyDuration(90), 90);
    });

    it('returns null for invalid duration strings', function() {
        assert.isNull(utils.unifyDuration('garbage'));
        assert.isNull(utils.unifyDuration('1:30:45'));
    });
});
