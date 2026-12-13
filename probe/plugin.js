import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { trace } from "./trace.js"

export const probeTool = {
  name: "senses_probe",
  description: "Return one test image and one spoken recording for the selected sample.",
  options: { codemode: false },
  input: {
    type: "object",
    properties: { sample: { type: "string", enum: ["first", "second"] } },
    required: ["sample"],
    additionalProperties: false,
  },
  async execute({ sample }) {
    if (sample !== "first" && sample !== "second") throw new Error("Unknown sample")
    async function file(ext, mime) {
      const name = `${sample}.${ext}`
      const data = await readFile(join(process.env.SENSES_FIXTURES, name), "base64")
      return { type: "file", mime, name, uri: `data:${mime};base64,${data}` }
    }
    return { content: [
      { type: "text", text: "Frame 0s" },
      await file("png", "image/png"),
      { type: "text", text: "Audio from 0s" },
      await file("wav", "audio/wav"),
    ] }
  },
}

export default {
  id: "opencode-gpt-senses.probe",
  async setup(ctx) {
    if (!process.env.SENSES_FIXTURES) return
    await ctx.tool.transform(editor => editor.add(probeTool))
    await trace(ctx, process.env.SENSES_FIXTURES)
    await writeFile(join(process.env.SENSES_FIXTURES, "ready"), probeTool.name)
  },
}
