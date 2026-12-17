/**
 * Minimal type declaration for `sharp`. The plugin does not install it: every DSH host carries it
 * (through @deepseek-ai/dsh-attachment-local), and image-compress.ts loads the host's copy.
 * Only what image-compress.ts uses.
 */
declare module "sharp" {
  interface Metadata {
    width?: number;
    height?: number;
  }
  interface ResizeOptions {
    width?: number;
    height?: number;
    fit?: "inside";
    withoutEnlargement?: boolean;
  }
  interface Sharp {
    metadata(): Promise<Metadata>;
    rotate(): Sharp;
    resize(options: ResizeOptions): Sharp;
    flatten(options: { background: string }): Sharp;
    jpeg(options: { quality: number }): Sharp;
    toBuffer(): Promise<Buffer>;
  }
  function sharp(
    input: string | Buffer,
    options?: { failOn?: "none" | "truncated" | "error" | "warning" },
  ): Sharp;
  export default sharp;
}
