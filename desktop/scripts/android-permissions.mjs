// After `tauri android init`, add the microphone permissions voice input needs.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri', 'gen', 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
let xml = readFileSync(file, 'utf8');
for (const p of ['android.permission.RECORD_AUDIO', 'android.permission.MODIFY_AUDIO_SETTINGS']) {
  if (!xml.includes(p)) xml = xml.replace(/<application/, `<uses-permission android:name="${p}" />\n    <application`);
}
writeFileSync(file, xml);
console.log('microphone permissions added to AndroidManifest.xml');
