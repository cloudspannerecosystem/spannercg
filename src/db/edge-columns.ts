/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { rowToEdge } from './queries';

// One dictionary per table. A graph and its coordinates have independent
// digests. After inflation, retain the column bytes and decode matched rows.
const stride = (count: number) => count <= 256 ? 1 : count <= 65536 ? 2 : 4;
export function encodeColumns(rows: unknown[][], sites: boolean) {
  const width = sites ? 2 : 5;
  const dict = new Map<unknown,number>([[null,0]]);
  for (const row of rows) {
    if (row.length !== width) throw Error('Malformed edge row');
    for (const x of row) if (!dict.has(x)) dict.set(x,dict.size);
  }
  const strings = Buffer.from(JSON.stringify([...dict.keys()]));
  const step = stride(dict.size);
  const out = Buffer.allocUnsafe(12 + strings.length + rows.length * width * step);
  out.set([0xff, 0x43, 1, width]);
  out.writeUInt32LE(rows.length,4);
  out.writeUInt32LE(strings.length,8);
  strings.copy(out,12);
  let pos = 12 + strings.length;
  for (let c=0; c<width; c++) for (const row of rows) {
    pos = out.writeUIntLE(dict.get(row[c])!,pos,step);
  }
  return out;
}

export class EdgeColumns {
  private readonly step: number;
  constructor(readonly width: number, readonly length: number, private values: unknown[], private data: Buffer) {
    this.step = stride(values.length);
    if (length * width * this.step !== data.length) throw Error('Invalid column size');
    for (let i=0; i<data.length; i+=this.step) {
      const n = data.readUIntLE(i,this.step);
      if (n >= values.length || (!n && width === 5 && i < 3*length*this.step))
        throw Error('Invalid column index');
    }
  }
  get(row: number, col: number) {
    return this.values[this.data.readUIntLE((col*this.length+row)*this.step,this.step)];
  }
}

export function decodeColumns(bytes: Buffer, direct: boolean) {
  const width = bytes[3];
  if (bytes.length < 12 || bytes[0] !== 255 || bytes[1] !== 67 || bytes[2] !== 1 || (width !== 5 && width !== 2))
    throw Error('Invalid column header');
  const start = 12 + bytes.readUInt32LE(8);
  const values = JSON.parse(bytes.toString('utf8',12,start));
  if (!Array.isArray(values) || values[0] !== null || values.some((v,i) =>
      i && (width === 5 ? typeof v !== 'string' : !Number.isSafeInteger(v)))) throw Error('Invalid column dictionary');
  const columns = new EdgeColumns(width, bytes.readUInt32LE(4), values, bytes.subarray(start));
  return direct ? columns : Array.from({length:columns.length}, (_,r) =>
    Array.from({length:width}, (_,c) => columns.get(r,c)));
}

// Links contain 1-based row ordinals. Preserve duplicates and original
// tie order without populating either index with Edge objects.
export function columnProjection(edges: EdgeColumns, points: EdgeColumns, owners: Set<string>) {
  if (edges.width !== 5 || points.width !== 2 || edges.length !== points.length)
    throw Error('Incomplete edge sites');
  function direction(col: number) {
    const heads = new Map<string,number>(), next = new Uint32Array(edges.length);
    for (let i=edges.length-1; i>=0; i--) {
      const id = edges.get(i,col) as string;
      if (!col && !owners.has(id)) throw Error('Invalid segment edge');
      next[i] = heads.get(id) ?? 0;
      heads.set(id,i+1);
    }
    return { get(id: string) {
      let pos = heads.get(id);
      if (!pos) return;
      const rows = [];
      while (pos) {
        const i: number = pos - 1;
        rows.push(rowToEdge({source:edges.get(i,0) as string, target:edges.get(i,1) as string,
          kind:edges.get(i,2) as string, metadata:edges.get(i,3) as string|null, provenance:edges.get(i,4) as string|null,
          line:points.get(i,0) as number|null, col:points.get(i,1) as number|null}));
        pos = next[i];
      }
      return rows;
    }};
  }
  return {source:direction(0),target:direction(1)};
}
