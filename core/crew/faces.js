'use strict';
// Face ids for crew members. The app draws them (app/js/crew-faces.js); the core only validates ids.
const FACES = ['hook', 'block', 'arch', 'notch', 'twin', 'slot', 'step', 'ring'];
module.exports = { FACES, isFace: (f) => FACES.includes(f) };
