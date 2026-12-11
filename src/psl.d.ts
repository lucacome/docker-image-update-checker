// psl ships types under a top-level "types" field that NodeNext resolution
// ignores (its exports map has no "types" condition), so declare the slice
// of the API this project uses: get() returns the registrable domain or null.
declare module 'psl' {
  export function get(domain: string): string | null
}
