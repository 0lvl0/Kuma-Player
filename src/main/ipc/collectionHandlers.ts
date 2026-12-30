import type { CollectionSummary } from "../db/repositories/collectionsRepository.js";

export interface CollectionCreatePayload {
  name: string;
}

export interface CollectionRenamePayload {
  collectionId: number;
  name: string;
}

export interface CollectionWorkPayload {
  collectionId: number;
  workId: string;
}

interface CollectionCreateOptions {
  create: (name: string) => CollectionSummary;
}

interface CollectionRenameOptions {
  rename: (collectionId: number, name: string) => void;
}

interface CollectionDeleteOptions {
  delete: (collectionId: number) => void;
}

interface CollectionWorkOptions {
  addWork?: (collectionId: number, workId: string) => boolean;
  removeWork?: (collectionId: number, workId: string) => void;
}

export function createCollectionCreateHandler({ create }: CollectionCreateOptions) {
  return async (payload: CollectionCreatePayload): Promise<CollectionSummary> => {
    const name = normalizeName(payload.name);
    return create(name);
  };
}

export function createCollectionRenameHandler({ rename }: CollectionRenameOptions) {
  return async (payload: CollectionRenamePayload): Promise<{ ok: true }> => {
    rename(payload.collectionId, normalizeName(payload.name));
    return { ok: true };
  };
}

export function createCollectionDeleteHandler(options: CollectionDeleteOptions) {
  return async (payload: { collectionId: number }): Promise<{ ok: true }> => {
    options.delete(payload.collectionId);
    return { ok: true };
  };
}

export function createCollectionAddWorkHandler({ addWork }: Required<Pick<CollectionWorkOptions, "addWork">>) {
  return async (payload: CollectionWorkPayload): Promise<{ ok: true; added: boolean }> => {
    const added = addWork(payload.collectionId, normalizeWorkId(payload.workId));
    return { ok: true, added };
  };
}

export function createCollectionRemoveWorkHandler({ removeWork }: Required<Pick<CollectionWorkOptions, "removeWork">>) {
  return async (payload: CollectionWorkPayload): Promise<{ ok: true }> => {
    removeWork(payload.collectionId, normalizeWorkId(payload.workId));
    return { ok: true };
  };
}

function normalizeName(name: string): string {
  const normalized = name.trim();
  if (!normalized) {
    throw new Error("列表名称不能为空。");
  }
  return normalized;
}

function normalizeWorkId(workId: string): string {
  const normalized = workId.trim();
  if (!normalized) {
    throw new Error("作品不能为空。");
  }
  return normalized;
}
