'use client';

import * as d3 from 'd3';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type FC,
  type ReactNode,
} from 'react';
import { useStore } from 'zustand';
import type { ExternalIdentityStoreHandle, Identity } from '@physarum/core';
import { identityGossipStore, type IdentityGossipRoomState } from '@physarum/core';

/** Neutral palette (zinc-like) for SVG styling without app-specific color modules */
const colors = {
  zinc: {
    100: '#f4f4f5',
    300: '#d4d4d8',
    500: '#71717a',
    600: '#52525b',
  },
  red: { 500: '#ef4444' },
} as const;

const emptyRoom: IdentityGossipRoomState = {
  selfId: null,
  aliveStatus: {},
  lastSeen: {},
  links: [],
};

export interface GossipGraphProps {
  /** Must match the room id passed to {@link Physarum.joinRoom} with identity gossip enabled. */
  roomId: string;
  /** Same store instance passed to {@link PhysarumOptions.identityStore} (or from {@link createExternalIdentityStore}). */
  identityStore: ExternalIdentityStoreHandle;
  /** Local participant identity (e.g. from your Physarum options / wallet state). */
  currentIdentity: Identity | null;
  /** Optional per-peer accent colors (e.g. game player colors keyed by id public key). */
  peerColors?: Record<string, string>;
  /** Optional overlay (e.g. peer messages UI) rendered at the bottom of the graph container. */
  footer?: ReactNode;
  className?: string;
}

export const GossipGraph: FC<GossipGraphProps> = ({
  roomId,
  identityStore,
  currentIdentity,
  peerColors,
  footer,
  className,
}) => {
  const roomState = useStore(
    identityGossipStore,
    useCallback((s) => s.rooms[roomId] ?? emptyRoom, [roomId])
  );

  const getIdentityFromIdPublicKey = useStore(
    identityStore,
    (s) => s.getIdentityFromIdPublicKey
  );

  const { aliveStatus, links } = roomState;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const graphData = useMemo(() => {
    const nodes = Object.keys(aliveStatus).map((id) => ({
      id,
      label:
        id === currentIdentity?.idPublicKey
          ? (currentIdentity.name ?? 'Unknown')
          : (getIdentityFromIdPublicKey(id)?.name ?? 'Unknown'),
      subLabel: `${id.substring(0, 6)}...${id.substring(id.length - 6)}`,
      fill: aliveStatus[id] ? colors.zinc[100] : colors.red[500],
    }));

    const edges = links.map((link, index) => ({
      id: `${link.source}->${link.target}-${index}`,
      source: link.source,
      target: link.target,
    }));

    return { nodes, edges };
  }, [aliveStatus, links, currentIdentity, getIdentityFromIdPublicKey]);

  type NodeDatum = {
    id: string;
    label: string;
    subLabel: string;
    fill: string;
    x?: number;
    y?: number;
    vx?: number;
    vy?: number;
    fx?: number | null;
    fy?: number | null;
  };

  type LinkDatum = d3.SimulationLinkDatum<NodeDatum> & { id: string };

  function isNodeDatum(value: unknown): value is NodeDatum {
    return (
      typeof value === 'object' &&
      value !== null &&
      'x' in value &&
      'y' in value
    );
  }

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    if (svgRef.current) {
      svgRef.current.remove();
      svgRef.current = null;
    }

    const width = container.clientWidth || 600;
    const height = container.clientHeight || 300;

    const svg = d3
      .select(container)
      .append('svg')
      .attr('width', width)
      .attr('height', height)
      .attr('viewBox', `0 0 ${width} ${height}`)
      .style('borderRadius', '0.375rem');
    const maybeSvgNode = svg.node();
    svgRef.current =
      maybeSvgNode instanceof SVGSVGElement ? maybeSvgNode : null;

    const nodes: NodeDatum[] = graphData.nodes.map((n) => ({ ...n }));
    const nodeIds = new Set(nodes.map((node) => node.id));

    const edges: LinkDatum[] = graphData.edges
      .filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target))
      .map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
      }));

    const linkForce = d3
      .forceLink<NodeDatum, LinkDatum>(edges)
      .id((d) => d.id)
      .distance(80)
      .strength(0.4);

    const simulation = d3
      .forceSimulation<NodeDatum>(nodes)
      .force('link', linkForce)
      .force('charge', d3.forceManyBody<NodeDatum>().strength(-250))
      .force('collide', d3.forceCollide<NodeDatum>().radius(24))
      .force('center', d3.forceCenter(width / 2, height / 2));

    const link = svg
      .append('g')
      .attr('stroke', colors.zinc[600])
      .attr('stroke-opacity', 0.6)
      .selectAll('line')
      .data(linkForce.links())
      .join('line')
      .attr('stroke-width', 1.5);

    const nodeGroup = svg
      .append('g')
      .attr('cursor', 'grab')
      .selectAll<SVGGElement, NodeDatum>('g')
      .data(simulation.nodes())
      .join('g')
      .call(
        d3
          .drag<SVGGElement, NodeDatum>()
          .on(
            'start',
            (
              event: d3.D3DragEvent<
                SVGGElement,
                NodeDatum,
                NodeDatum | undefined
              >,
              d: NodeDatum
            ) => {
              if (!event.active) simulation.alphaTarget(0.3).restart();
              d.fx = d.x ?? null;
              d.fy = d.y ?? null;
            }
          )
          .on(
            'drag',
            (
              event: d3.D3DragEvent<
                SVGGElement,
                NodeDatum,
                NodeDatum | undefined
              >,
              d: NodeDatum
            ) => {
              d.fx = event.x;
              d.fy = event.y;
            }
          )
          .on(
            'end',
            (
              event: d3.D3DragEvent<
                SVGGElement,
                NodeDatum,
                NodeDatum | undefined
              >,
              d: NodeDatum
            ) => {
              if (!event.active) simulation.alphaTarget(0);
              d.fx = null;
              d.fy = null;
            }
          )
      );

    nodeGroup
      .append('circle')
      .attr('r', 10)
      .attr('fill', (d: NodeDatum) => peerColors?.[d.id] ?? d.fill)
      .attr('stroke', colors.zinc[500])
      .attr('stroke-width', 1);

    nodeGroup
      .append('text')
      .attr('x', 12)
      .attr('y', -2)
      .attr('fill', colors.zinc[100])
      .attr('font-size', 12)
      .text((d: NodeDatum) => d.label);

    nodeGroup
      .append('text')
      .attr('x', 12)
      .attr('y', 12)
      .attr('fill', colors.zinc[300])
      .attr('font-size', 10)
      .text((d: NodeDatum) => d.subLabel);

    simulation.on('tick', () => {
      link
        .attr('x1', (d) => (isNodeDatum(d.source) ? (d.source.x ?? 0) : 0))
        .attr('y1', (d) => (isNodeDatum(d.source) ? (d.source.y ?? 0) : 0))
        .attr('x2', (d) => (isNodeDatum(d.target) ? (d.target.x ?? 0) : 0))
        .attr('y2', (d) => (isNodeDatum(d.target) ? (d.target.y ?? 0) : 0));

      nodeGroup.attr('transform', (d) => `translate(${d.x ?? 0},${d.y ?? 0})`);
    });

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const cr = entry.contentRect;
        svg
          .attr('width', cr.width)
          .attr('height', cr.height)
          .attr('viewBox', `0 0 ${cr.width} ${cr.height}`);
        simulation.force('center', d3.forceCenter(cr.width / 2, cr.height / 2));
        simulation.alpha(0.3).restart();
      }
    });
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      simulation.stop();
      svg.remove();
    };
  }, [graphData, peerColors]);

  return (
    <div
      ref={containerRef}
      className={className ?? 'relative h-[300px] w-full overflow-hidden rounded-md'}
    >
      {footer ? (
        <div className='pointer-events-auto absolute bottom-0 left-0 right-0 z-10'>
          {footer}
        </div>
      ) : null}
    </div>
  );
};

export default GossipGraph;
