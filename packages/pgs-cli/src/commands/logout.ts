import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

export const logoutCommand = new Command('logout')
  .description('Clear the local pgs session and GitHub access token.')
  .action(async () => {
    const path = join(homedir(), '.pgs', 'config.json');
    await rm(path, { force: true });
    process.stdout.write('Signed out. Run `pgs login` to sign in again.\n');
  });
