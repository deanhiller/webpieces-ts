#!/usr/bin/env node
import 'reflect-metadata';
import { runMain } from '@webpieces/rules-config';
import { PrGateContainer } from './pr-gate-container';
import { BuildDaemon } from './buildd/build-daemon';
import { BuildDaemonVersion } from './buildd/build-daemon-client';

/**
 * `wp-buildd` — the machine-wide build daemon (#1495). Nobody runs it by hand: the first `wp-*` build that
 * finds no daemon starts this, detached, and a newer release's build starts its own, which takes the older
 * one over. It exits by itself after half an hour with nothing running or waiting.
 */
const container = new PrGateContainer().create();
runMain(async (): Promise<void> => {
    const daemon = container.get(BuildDaemon);
    await daemon.run(container.get(BuildDaemonVersion).current());
});
