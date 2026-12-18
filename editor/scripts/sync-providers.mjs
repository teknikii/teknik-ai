// Copies the one provider layer (packages/providers) into the editor's web source, like bin/sync-providers.sh
// does for app/ and extension/. Never edit web/src/providers.js by hand.
import { copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
copyFileSync(join(root, 'packages', 'providers', 'index.js'), join(root, 'editor', 'web', 'src', 'providers.js'));
console.log('providers synced into editor/web/src/providers.js');
