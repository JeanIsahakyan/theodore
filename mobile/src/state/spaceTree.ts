/**
 * The right drawer's state (zustand): the tree the open screen registered
 * (`useRegisterSpaceTree`) and whether the drawer shows. A screen without
 * sub-spaces registers nothing: no header button, no edge swipe.
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import type { ContextMeter } from '../ui/contextMeter';
import type { TreeSource } from '../ui/spaceTree';

interface SpaceTreeState {
  tree: TreeSource | null;
  open: boolean;
  /** The open space's context window (the header's ring); `null`: none. */
  meter: ContextMeter | null;
}

export const useSpaceTree = create<SpaceTreeState>(() => ({
  tree: null,
  open: false,
  meter: null,
}));

export const openSpaceTree = () =>
  useSpaceTree.setState((s) => (s.tree ? { open: true } : {}));
export const closeSpaceTree = () => useSpaceTree.setState({ open: false });

/** A screen's tree while it is mounted; `null` clears it. A changed tree
 *  (a poll) replaces the old one and leaves the drawer as it is. */
export function useRegisterSpaceTree(tree: TreeSource | null): void {
  useEffect(() => {
    useSpaceTree.setState(tree ? { tree } : { tree: null, open: false });
  }, [tree]);
  useEffect(() => () => useSpaceTree.setState({ tree: null, open: false }), []);
}

/** The open space's context meter while it is mounted (the header's ring). */
export function useRegisterContextMeter(meter: ContextMeter | null): void {
  useEffect(() => {
    useSpaceTree.setState({ meter });
  }, [meter]);
  useEffect(() => () => useSpaceTree.setState({ meter: null }), []);
}
