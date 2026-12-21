'use strict';
// The relay a computer uses for its linked phones until the owner picks another one or turns it off
// (contracts section 46.5). An owner exception to the "never preselect our hosted services" rule
// (owner, 2026-12-21: "Preselect Teknik Cloud"), so linking from mobile data needs no choice at all.
// It applies only to the phone link relay, which carries end-to-end encrypted messages and stores nothing.
// Self-hosters and forks: set TEKNIK_LINK_RELAY to their own relay, or to "off"; or edit this line.
module.exports = { DEFAULT_RELAY: 'https://cloud.teknik.sh' };
