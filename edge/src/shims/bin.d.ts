declare module "*.bin" {
  const data: ArrayBuffer;
  export default data;
}

declare const Buffer: { from(data: ArrayBuffer): Uint8Array };
