// Teknik Crew faces: original geometric heads built from the logomark's language (one big rounded
// corner, square cuts, offset blocks). Solid teal head, dark features. States animate with CSS
// (app/crew.css): idle blinks, thinking looks up with a pulse, talking moves the mouth.
// Ids must match core/crew/faces.js.

const HEADS = {
  // Logomark piece: sharp top-left and bottom-right, big rounded top-right and bottom-left.
  hook: { d: 'M7 7H31A10 10 0 0 1 41 17V41H17A10 10 0 0 1 7 31Z', eyes: 'dot', ey: 22, mouth: 31 },
  block: { d: 'M6 15A8 8 0 0 1 14 7H34A8 8 0 0 1 42 15V33A8 8 0 0 1 34 41H14A8 8 0 0 1 6 33Z', eyes: 'square', ey: 21, mouth: 31 },
  arch: { d: 'M7 41V24A17 17 0 0 1 41 24V41Z', eyes: 'dot', ey: 25, mouth: 34 },
  // Square notch out of the top-right corner, like the gap between the logomark's two pieces.
  notch: { d: 'M15 7H29V15H41V33A8 8 0 0 1 33 41H15A8 8 0 0 1 7 33V15A8 8 0 0 1 15 7Z', eyes: 'slot', ey: 23, mouth: 32 },
  // Head with a small offset block above the left side.
  twin: { d: 'M7 20A8 8 0 0 1 15 12H33A8 8 0 0 1 41 20V33A8 8 0 0 1 33 41H15A8 8 0 0 1 7 33Z M5 4H14V11H5Z', eyes: 'dot', ey: 25, mouth: 34 },
  slot: { d: 'M4 20A8 8 0 0 1 12 12H36A8 8 0 0 1 44 20V30A8 8 0 0 1 36 38H12A8 8 0 0 1 4 30Z', eyes: 'slot', ey: 22, mouth: 30 },
  // Rounded on the left, square on the right: half of the hook.
  step: { d: 'M7 17A10 10 0 0 1 17 7H41V41H17A10 10 0 0 1 7 31Z', eyes: 'square', ey: 22, mouth: 31 },
  ring: { d: 'M24 6A18 18 0 1 1 23.99 6Z', eyes: 'dot', ey: 22, mouth: 31 },
};

export const FACE_IDS = Object.keys(HEADS);

function eyes(kind, y) {
  const xs = [18.5, 29.5];
  if (kind === 'slot') return xs.map((x) => `<rect x="${x - 3.2}" y="${y - 1.4}" width="6.4" height="2.8" rx="1.4"/>`).join('');
  if (kind === 'square') return xs.map((x) => `<rect x="${x - 2.4}" y="${y - 2.4}" width="4.8" height="4.8" rx="1.2"/>`).join('');
  return xs.map((x) => `<circle cx="${x}" cy="${y}" r="2.7"/>`).join('');
}

// SVG markup for a face. size in px; state: idle | thinking | talking.
export function faceSvg(id, { size = 32, state = 'idle', label = '' } = {}) {
  const h = HEADS[id] || HEADS.hook;
  const aria = label ? `role="img" aria-label="${label.replace(/[<>&"]/g, '')}"` : 'aria-hidden="true"';
  return `<svg class="crew-face" data-state="${state}" viewBox="0 0 48 48" width="${size}" height="${size}" style="width:${size}px;height:${size}px" ${aria}>`
    + `<path class="head" fill-rule="evenodd" d="${h.d}"/>`
    + `<g class="ink"><g class="eyes">${eyes(h.eyes, h.ey)}</g>`
    + `<rect class="mouth" x="19" y="${h.mouth - 1.3}" width="10" height="2.6" rx="1.3"/></g>`
    + '<rect class="think" x="40" y="2" width="6" height="6" rx="1.6"/>'
    + '</svg>';
}

// A DOM node wrapping the face, with a setter for the state.
export function faceNode(id, opts = {}) {
  const span = document.createElement('span');
  span.className = 'crew-face-wrap';
  span.innerHTML = faceSvg(id, opts);
  span.setState = (state) => { const s = span.querySelector('svg'); if (s) s.dataset.state = state; };
  return span;
}
