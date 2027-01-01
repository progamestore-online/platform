import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { sdkSourceHash } from '../src/tools/sdk-generated.ts';

test('SDK reference matches the SDK source', async () => {
  const dir = new URL('../../../packages/games-sdk/src/', import.meta.url);
  const hash = createHash('sha256');
  for (const name of (await readdir(dir)).sort()) {
    hash.update(name);
    hash.update(await readFile(new URL(name, dir)));
  }
  assert.equal(hash.digest('hex'), sdkSourceHash, 'Regenerate SDK reference from SDK declarations');
});

test('registered tools match the documented PGS inventory', async () => {
  const src = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const names = [...src.matchAll(/registerTool\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]).sort();
  assert.deepEqual(
    names,
    [
      'whoami',
      'list_templates',
      'create_game',
      'creation_status',
      'list_files',
      'read_file',
      'search_files',
      'write_files',
      'delete_file',
      'deploy_status',
      'publish_game',
      'get_legacy_adoption',
      'confirm_legacy_adoption',
      'get_trusted_release_recovery',
      'abandon_unpublished_release',
      'design_read',
      'design_write',
      'shared_assets_list',
      'shared_asset_get',
      'shared_asset_my_list',
      'shared_asset_prepare_publish',
      'shared_asset_confirm_publish',
      'shared_asset_prepare_retire',
      'shared_asset_confirm_retire',
      'venue_asset_guide',
      'publish_venue_asset',
      'game_info',
      'list_games',
      'platform_guide',
      'sdk_reference',
      'related_community_posts',
      'community_get_creator_posts',
      'mcp_audit_log',
    ].sort(),
  );
});
