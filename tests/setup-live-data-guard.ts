/** Setup file: refuses to delete DevFlow's live data folders from any test (tests/live-data-guard.ts). */
import path from 'path';
import { installLiveDataGuard } from './live-data-guard';

installLiveDataGuard(path.resolve(__dirname, '..'));
