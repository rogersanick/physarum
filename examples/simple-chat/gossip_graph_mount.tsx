import { createRoot, type Root } from 'react-dom/client';
import type { ExternalIdentityStoreHandle, Identity } from '@physarum/core';
import { GossipGraph } from '@physarum/react';

let root: Root | null = null;

export function mountGossipGraph(
  container: HTMLElement,
  props: {
    roomId: string;
    identityStore: ExternalIdentityStoreHandle;
    currentIdentity: Identity;
  }
): void {
  root?.unmount();
  root = createRoot(container);
  root.render(
    <GossipGraph
      className='gossip-graph-inner'
      roomId={props.roomId}
      identityStore={props.identityStore}
      currentIdentity={props.currentIdentity}
    />
  );
}
