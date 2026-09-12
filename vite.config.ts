import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sites } from '@openai/sites-vite-plugin';
import tailwindcss from '@tailwindcss/postcss';
import vinext from 'vinext';
import { defineConfig, type UserConfig } from 'vite';
import hostingConfig from './.openai/hosting.json';

const { d1, r2 } = hostingConfig;

type LocalD1Manifest = {
  repositoryRoot: string;
  persistenceRoot: string;
  binding: string;
  databaseName: string;
  localIdentity: string;
};

const repositoryRoot = path.dirname(fileURLToPath(import.meta.url));
const localD1Manifest = JSON.parse(
  fs.readFileSync(path.join(repositoryRoot, 'local-d1.manifest.json'), 'utf8'),
) as LocalD1Manifest;
const localD1PersistenceRoot = path.resolve(
  repositoryRoot,
  localD1Manifest.persistenceRoot,
);

if (d1 !== localD1Manifest.binding) {
  throw new Error('Local D1 binding must match the canonical manifest');
}

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === 'seatbelt';

const sharedBindingConfig = {
  main: 'vinext/server/fetch-handler',
  compatibility_flags: ['nodejs_compat'],
  r2_buckets: r2
    ? [
        {
          binding: r2,
          bucket_name: 'motoworks-files',
        },
      ]
    : [],
};

const productionBindingConfig = {
  ...sharedBindingConfig,
  d1_databases: d1
    ? [
        {
          binding: d1,
          database_name: 'motoworks-db',
          database_id: '29bebecb-3552-4da7-a099-4622392a059d',
        },
      ]
    : [],
};

const localBindingConfig = {
  ...sharedBindingConfig,
  d1_databases: [
    {
      binding: localD1Manifest.binding,
      database_name: localD1Manifest.databaseName,
      database_id: localD1Manifest.localIdentity,
    },
  ],
};

export default defineConfig(async ({ command }) => {
  const isLocalDevelopment = command === 'serve';
  // Keep Wrangler and Miniflare state project-local. These are non-secret tool
  // settings; application environment belongs in ignored `.env*` files.
  process.env.WRANGLER_WRITE_LOGS ??= 'false';
  process.env.WRANGLER_LOG_PATH ??= '.wrangler/logs';
  process.env.MINIFLARE_REGISTRY_PATH ??= '.wrangler/registry';

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const { cloudflare } = await import('@cloudflare/vite-plugin');

  return {
    css: { postcss: { plugins: [tailwindcss()] } },
    server: {
      host: '0.0.0.0',
      allowedHosts: true,
      ...(isCodexSeatbeltSandbox
        ? { watch: { useFsEvents: false, usePolling: true } }
        : {}),
    },
    plugins: [
      vinext(),
      sites(),
      cloudflare({
        viteEnvironment: { name: 'rsc', childEnvironments: ['ssr'] },
        config: isLocalDevelopment ? localBindingConfig : productionBindingConfig,
        ...(isLocalDevelopment
          ? { persistState: { path: localD1PersistenceRoot } }
          : {}),
      }),
    ],
  } as UserConfig;
});
