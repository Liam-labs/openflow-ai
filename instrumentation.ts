
import { getDevflowHome } from '@/lib/home-dir';/**
 * Next.js Instrumentation
 * Sets up global error handlers and starts background monitoring subsystems.
 *
 * Each monitoring subsystem lives in lib/monitors/ for maintainability.
 * All setInterval timers are tracked in a global registry so they can be
 * cleared on hot-reload, preventing memory leaks in development.
 */

const LOG_DIR = `${getDevflowHome()}/logs`;

// Global registry for hot-reload cleanup
declare global {
  var __devflowCleanups: Array<() => void> | undefined;
}

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Write the real connection address on every request, before anything else can answer one (lib/peer-stamp.ts). Without it the
    // server cannot tell a caller on this machine from one who only claims to be, so local trust is switched off for the process.
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      try {
        const { installPeerStamp } = await import('@/lib/peer-stamp');
        installPeerStamp();
      } catch (error) {
        process.env.DEVFLOW_REQUIRE_TOKEN = '1';
        console.error('[peer-stamp] not installed, so same-machine trust is OFF and every request needs a token:', error instanceof Error ? error.message : error);
      }
    }
    // Agents reach this app through DEVFLOW_URL. Point a same-machine address at the port the server really uses (lib/own-url.ts).
    try {
      const { alignOwnUrlInEnv } = await import('@/lib/own-url');
      const aligned = alignOwnUrlInEnv();
      if (aligned) console.log(`[own-url] agents will reach this app at ${aligned}`);
    } catch (error) {
      console.error('[own-url] could not check DEVFLOW_URL:', error instanceof Error ? error.message : error);
    }
    // Keys saved by the setup wizard live in a private file the app reads itself; values already in the environment win.
    try {
      const { loadSecretsIntoEnv } = await import('@/lib/secret-store');
      // Keys the Connections page saved in .UserData/connectors.env move into the store once, before the store is loaded.
      try {
        const { moveLegacyConnectorEnv } = await import('@/lib/connectors/legacy-env');
        const moved = await moveLegacyConnectorEnv();
        if (moved.status === 'moved') console.log(`[secret-store] moved ${moved.moved.length} connector key(s) from connectors.env${moved.replaced.length ? `; replaced a different stored value for ${moved.replaced.join(', ')}` : ''}`);
        if (moved.status === 'kept') console.error(`[secret-store] connectors.env kept: a key did not move cleanly (${moved.refused.concat(moved.moved).length} names checked). The backup is ${moved.backup}`);
      } catch (error) {
        console.error('[secret-store] connectors.env not moved:', error instanceof Error ? error.message : error);
      }
      // Every value in the store is encrypted at rest. An older file with plain values is upgraded once, and put back untouched if it does not read back the same.
      try {
        const { resolveSecretStore, FileSecretStore } = await import('@/lib/secret-store');
        const store = resolveSecretStore();
        if (store instanceof FileSecretStore) {
          const upgraded = store.upgradeToEncrypted();
          if (upgraded.length) console.log(`[secret-store] encrypted ${upgraded.length} stored value(s)`);
        }
      } catch (error) {
        console.error('[secret-store] not encrypted:', error instanceof Error ? error.message : error);
      }
      loadSecretsIntoEnv();
    } catch (error) {
      console.error('[secret-store] not loaded:', error instanceof Error ? error.message : error);
    }
    // Reachable from other computers without a sign-in password: refuse to start (lib/exposure-guard.ts). Not under test runners.
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      try {
        const { checkExposureAtStartup, EXIT_CODE_EXPOSED_WITHOUT_LOGIN } = await import('@/lib/exposure-guard');
        const verdict = await checkExposureAtStartup();
        if (!verdict.ok) {
          console.error(`[exposure-guard] ${verdict.message}`);
          process.exit(EXIT_CODE_EXPOSED_WITHOUT_LOGIN);
        }
      } catch (error) {
        console.error('[exposure-guard] could not check:', error instanceof Error ? error.message : error);
      }
    }
    const fs = (await import('fs')).default;
    const path = (await import('path')).default;

    // Clear timers from any previous hot-reload cycle before re-registering
    if (global.__devflowCleanups) {
      for (const fn of global.__devflowCleanups) {
        try { fn(); } catch { /* ignore cleanup errors */ }
      }
    }
    // Cleanups are now module-scoped so startSubsystems() can access them
    if (!global.__devflowCleanups) {
      global.__devflowCleanups = [];
    }

    function logToFile(message: string) {
      try {
        const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
        fs.appendFileSync(path.join(LOG_DIR, 'error.log'), `${timestamp}: ${message}\n`);
      } catch { /* Can't log, ignore */ }
    }

    // Global process error handlers
    process.on('uncaughtException', (error: Error) => {
      if (error.message?.includes('Controller is already closed')) return;
      console.error('Uncaught Exception:', error);
      logToFile(`uncaughtException: ${error.message}\n${error.stack}`);
    });

    process.on('unhandledRejection', (reason: unknown) => {
      if (reason instanceof Error && reason.message?.includes('Controller is already closed')) return;
      console.error('Unhandled Rejection:', reason);
      logToFile(`unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}`);
    });

    // Graceful shutdown — emit system:restarting, clear timers, exit cleanly
    let shuttingDown = false;
    const gracefulShutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        const { eventBus } = await import('./lib/event-bus');
        eventBus.emitEvent('system:restarting', { reason: signal, timestamp: new Date().toISOString() });
        // Brief pause so SSE clients receive the restarting event before the socket closes
        await new Promise(r => setTimeout(r, 200));
      } catch { /* best-effort */ }
      // Clear all registered subsystem timers
      if (global.__devflowCleanups) {
        for (const fn of global.__devflowCleanups) {
          try { fn(); } catch { /* ignore */ }
        }
        global.__devflowCleanups = [];
      }
      process.exit(0);
    };
    process.on('SIGTERM', () => { gracefulShutdown('SIGTERM').catch(() => process.exit(0)); });
    process.on('SIGINT',  () => { gracefulShutdown('SIGINT').catch(() => process.exit(0)); });

    // Defer all subsystem startup by 3 seconds to let the HTTP server become responsive first.
    // Without this, the monitors' internal HTTP requests deadlock the event loop during startup.
    setTimeout(async () => {
      try {
        const { startSubsystems } = await import('./instrumentation-node');
        await startSubsystems();
      } catch (err) {
        console.error('[DevFlow] Subsystem startup failed:', err instanceof Error ? err.message : String(err));
      }
    }, 3000);
  }
}
