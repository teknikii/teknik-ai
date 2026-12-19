#!/usr/bin/env node
'use strict';
// Old name of teknik-engine.js (Teknik Engine), kept so existing installs, services and requires keep working.
module.exports = require('./teknik-engine.js');
if (require.main === module) module.exports.main();
