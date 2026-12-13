import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REPO = 'charantek1styearbtech/andriod-mcp';
const ROOT = path.resolve(__dirname, '../..');

function readVersion() {
  const gradlePath = path.join(ROOT, 'app/build.gradle.kts');
  const gradle = fs.readFileSync(gradlePath, 'utf-8');
  const codeMatch = gradle.match(/versionCode\s*=\s*(\d+)/);
  const nameMatch = gradle.match(/versionName\s*=\s*"([^"]+)"/);
  return {
    versionCode: codeMatch ? parseInt(codeMatch[1], 10) : 1,
    versionName: nameMatch ? nameMatch[1] : '1.0.0',
  };
}

function findApk() {
  const candidates = [
    path.join(ROOT, 'app/build/outputs/apk/debug/andriod-agent.apk'),
    path.join(ROOT, 'app/build/outputs/apk/debug/app-debug.apk'),
    path.join(ROOT, 'app/build/outputs/apk/release/app-release.apk'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function parseArgs(argv) {
  const args = { metadataOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--metadata-only') {
      args.metadataOnly = true;
    } else if (arg === '--tag') {
      args.tag = argv[++i];
    } else if (arg === '--name') {
      args.name = argv[++i];
    } else if (arg === '--notes' || arg === '-m') {
      args.notes = argv[++i];
    } else if (arg === '--apk') {
      args.apk = argv[++i];
    }
  }
  return args;
}

function writeMetadata(metadata) {
  const json = JSON.stringify(metadata, null, 2) + '\n';
  for (const target of [path.join(ROOT, 'version.json'), path.join(ROOT, 'backend/version.json')]) {
    fs.writeFileSync(target, json, 'utf-8');
    console.log(`[GitHub Release] Updated ${path.relative(ROOT, target)}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { versionCode, versionName } = readVersion();
  const tag = args.tag || `v${versionName}`;
  const releaseName = args.name || `Android MCP v${versionName} (Build ${versionCode})`;
  const body = args.notes || `Release v${versionName} (Build ${versionCode}). Bug fixes and improvements.`;
  const apkPath = args.apk ? path.resolve(args.apk) : findApk();

  if (!apkPath || !fs.existsSync(apkPath)) {
    console.error('Error: Could not find a built APK. Run `./gradlew assembleDebug` first.');
    process.exit(1);
  }

  const apkBuffer = fs.readFileSync(apkPath);
  const apkSha256 = crypto.createHash('sha256').update(apkBuffer).digest('hex');
  const downloadUrl = `https://github.com/${REPO}/releases/download/${tag}/andriod-agent.apk`;

  const metadata = {
    versionCode,
    versionName,
    changelog: body,
    apkSize: apkBuffer.length,
    apkSha256,
    downloadUrl,
    publishedAt: new Date().toISOString(),
  };

  writeMetadata(metadata);
  console.log(`[GitHub Release] APK: ${apkPath} (${(apkBuffer.length / (1024 * 1024)).toFixed(2)} MB)`);
  console.log(`[GitHub Release] SHA256: ${apkSha256}`);

  if (args.metadataOnly) {
    console.log('[GitHub Release] Metadata written. Skipping release creation (--metadata-only).');
    return;
  }

  const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!TOKEN) {
    console.error('Error: GITHUB_TOKEN or GH_TOKEN environment variable is required.');
    process.exit(1);
  }

  const headers = {
    Authorization: `Bearer ${TOKEN}`,
    'User-Agent': 'Node-Release-Uploader',
    Accept: 'application/vnd.github.v3+json',
  };

  // 1. Create the release (or reuse an existing one for the same tag)
  let release = null;
  const getRes = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/${tag}`, { headers });

  if (getRes.ok) {
    release = await getRes.json();
    console.log(`[GitHub Release] Release ${tag} already exists (id: ${release.id}).`);
  } else if (getRes.status === 404) {
    console.log(`[GitHub Release] Creating release ${tag}...`);
    const createRes = await fetch(`https://api.github.com/repos/${REPO}/releases`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: tag,
        target_commitish: 'main',
        name: releaseName,
        body,
        draft: false,
        prerelease: false,
      }),
    });
    if (!createRes.ok) {
      console.error('[GitHub Release] Failed to create release:', await createRes.text());
      process.exit(1);
    }
    release = await createRes.json();
    console.log(`[GitHub Release] Created release ${tag} (id: ${release.id})`);
  } else {
    console.error(`[GitHub Release] Failed to look up release ${tag}: HTTP ${getRes.status}`);
    process.exit(1);
  }

  // 2. Replace any existing APK assets so re-runs stay idempotent
  for (const asset of release.assets || []) {
    if (asset.name === 'andriod-agent.apk' || asset.name === 'app-debug.apk') {
      console.log(`[GitHub Release] Deleting old asset ${asset.name} (${asset.id})...`);
      await fetch(`https://api.github.com/repos/${REPO}/releases/assets/${asset.id}`, {
        method: 'DELETE',
        headers,
      });
    }
  }

  // 3. Upload the freshly built APK
  const uploadUrl = release.upload_url.replace(/\{.*?\}$/, '') + '?name=andriod-agent.apk';
  console.log(`[GitHub Release] Uploading andriod-agent.apk (${(apkBuffer.length / (1024 * 1024)).toFixed(2)} MB)...`);
  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': String(apkBuffer.length),
    },
    body: apkBuffer,
  });

  if (!uploadRes.ok) {
    console.error('[GitHub Release] APK upload failed:', await uploadRes.text());
    process.exit(1);
  }

  const asset = await uploadRes.json();
  console.log('[GitHub Release] Upload complete.');
  console.log(`[GitHub Release] Download URL: ${asset.browser_download_url}`);
  console.log(`[GitHub Release] Release page: ${release.html_url}`);
}

main().catch((err) => {
  console.error('[GitHub Release] Fatal error:', err);
  process.exit(1);
});
