import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { finished } from "node:stream/promises";

import { cleanCodexCliNoise } from "./utils.js";
import { PLATFORM_CLIS, platformCliDirectory, platformCliEnvironment, resolvePlatformCli } from "./platformCli.js";
import { createRunWatchdog, resolveBotTimeouts } from "./runTimeouts.js";
import {codexForLaunch,codexSpawnMessage} from "./pluginCodexExecutable.js";

function makeRunId(messageId) {
  const safeMessageId = messageId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${safeMessageId}-${crypto
    .randomBytes(3)
    .toString("hex")}`;
}

export function buildCommand(config, outputPath, prompt, resumeSessionId) {
  const args = [];
  if (config.codex.cliMode === "local") {
    args.push(config.codex.localCliPath);
  } else if (config.codex.cliMode === "global") {
    // No-op: global mode uses the codex executable directly.
  } else {
    args.push("-y", config.codex.cliPackage);
  }

  args.push("-C", config.codex.workdir);
  // The human operator's bridge control plane must not be a robot tool.
  args.push("-c", 'plugins."codex-chat-bridge@codex-chat-bridge-local".enabled=false');
  if (config.codex.explicitSandbox) {
    args.push("--no-daemon", "--disable", "plugins", "-a", "never", "-c", 'approval_policy="never"', "-c", `sandbox_mode=${JSON.stringify(config.codex.sandbox)}`);
  }
  if (config.codex.reasoningEffort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(config.codex.reasoningEffort)}`);
  }

  if (config.codex.model) {
    args.push("--model", config.codex.model);
  }

  if (config.codex.sandbox) {
    args.push("--sandbox", config.codex.sandbox);
  }

  for (const dir of config.codex.addDirs) {
    args.push("--add-dir", dir);
  }

  args.push("exec");

  if (resumeSessionId) {
    args.push("resume");
  }

  args.push("--json");
  if (config.codex.explicitSandbox) args.push("--ignore-user-config");

  if (!resumeSessionId) {
    args.push("--color", "never");
  }

  args.push("--output-last-message", outputPath);

  if (config.codex.skipGitRepoCheck) {
    args.push("--skip-git-repo-check");
  }

  if (config.codex.ephemeral) {
    args.push("--ephemeral");
  }

  if (resumeSessionId) {
    args.push(resumeSessionId);
  }

  args.push(...config.codex.extraArgs, "--", prompt);

  return {
    command: config.codex.cliBin,
    args
  };
}

export class CodexRunError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "CodexRunError";
    this.details = details;
  }
}

export function createCodexRunner(config, options = {}) {
  return {
    async run({ prompt, messageId, onEvent, onStderr, resumeSessionId, signal }) {
      if (signal?.aborted) throw new CodexRunError("Codex execution cancelled", { cancelled: true });
      const timeoutPolicy = resolveBotTimeouts({}, config.codex);
      await fsp.mkdir(config.runtime.logDir, { recursive: true });
      if (config.bot?.platformCliEnabled && PLATFORM_CLIS[config.bot.platform]) await fsp.mkdir(platformCliDirectory(config, config.bot), { recursive: true });

      const runId = makeRunId(messageId);
      const outputPath = path.join(config.runtime.logDir, `${runId}.message.txt`);
      const transcriptPath = path.join(config.runtime.logDir, `${runId}.transcript.log`);
      const metadataPath = path.join(config.runtime.logDir, `${runId}.metadata.json`);

      const codex=await codexForLaunch(config.codex);
      if (signal?.aborted) throw new CodexRunError("Codex execution cancelled", {cancelled:true});
      const { command, args } = buildCommand({...config,codex}, outputPath, prompt, resumeSessionId);
      const transcriptStream = fs.createWriteStream(transcriptPath, { flags: "a" });
      const startedAt = Date.now();
      let stderrTail = "";
      let stdoutTail = "";
      let stdoutBuffer = "";
      let threadId = resumeSessionId || "";
      let terminal = "", turnAccepted = false;
      let lastAgentMessage = "";
      let completeProcess;
      let completionTimer;
      let watchdog;
      let abortRun;
      let runError;
      let exitDrainTimer;
      let cleanupRequested = false;
      const decoder = new StringDecoder("utf8");

      const parseEvent = (line) => {
        try {
          const event = JSON.parse(line);
          if (event.type === "turn.started") turnAccepted=true;
          if (event?.type === "thread.started" && typeof event.thread_id === "string") threadId = event.thread_id;
          if (event.type === "item.completed" && event.item?.type === "agent_message" &&
              typeof event.item.text === "string" && event.item.phase !== "commentary") lastAgentMessage = event.item.text;
          if (["turn.completed", "turn.failed"].includes(event.type) && !terminal) {
            terminal = event.type;
            watchdog?.stop();
            signal?.removeEventListener("abort", abortRun);
            // The turn is over even when CLI/MCP teardown keeps the process alive.
            completionTimer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) {
                cleanupRequested = child.kill();
              }
              completeProcess(terminal === "turn.completed" ? 0 : 1);
            }, options.completionGraceMs ?? 1000);
          }
          onEvent?.(event);
        } catch {
          // Non-JSON diagnostics belong in the private transcript only.
        }
      };

      const platform = config.bot?.platform;
      const env = PLATFORM_CLIS[platform] ? platformCliEnvironment(config, config.bot, process.env,
        config.bot.platformCliEnabled ? resolvePlatformCli(platform, config.platformClis?.[platform]) : "") : process.env;
      const child = spawn(command, args, {
        cwd: config.codex.workdir,
        env: { ...env, CODEX_CHAT_BRIDGE_CHILD: "1" },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      const captureTail = (current, chunk) => {
        const combined = `${current}${chunk.toString("utf8")}`;
        return combined.length > 8000 ? combined.slice(-8000) : combined;
      };

      child.stdout.on("data", (chunk) => {
        watchdog?.activity();
        transcriptStream.write(chunk);
        stdoutTail = captureTail(stdoutTail, chunk);

        stdoutBuffer += decoder.write(chunk);
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) {
            continue;
          }

          parseEvent(trimmed);
        }
      });

      child.stderr.on("data", (chunk) => {
        watchdog?.activity();
        transcriptStream.write(chunk);
        stderrTail = captureTail(stderrTail, chunk);
        onStderr?.(cleanCodexCliNoise(chunk.toString("utf8")));
      });

      const exitCode = await new Promise((resolve, reject) => {
        let settled = false;
        completeProcess = (code) => {
          if (settled) return;
          settled = true;
          stdoutBuffer += decoder.end();
          const finalLine = stdoutBuffer.trim();
          stdoutBuffer = "";
          if (finalLine) parseEvent(finalLine);
          resolve(terminal === "turn.completed" ? 0 : terminal === "turn.failed" ? 1 : code);
        };
        const fail = (message, details = {}) => {
          if (settled || terminal) return;
          settled = true;
          watchdog?.stop();
          child.kill();
          reject(
            new CodexRunError(message, {
              outputPath,
              transcriptPath,
              metadataPath,
              stdoutTail,
              stderrTail,
              ...details
            })
          );
        };
        watchdog = createRunWatchdog(timeoutPolicy, { ...options.watchdog,
          onTimeout: (details) => fail(details.timeoutType === "idle"
            ? "Codex execution timed out: no process output within the configured idle limit"
            : "Codex execution timed out: configured total task limit reached", details) });
        abortRun = () => fail("Codex execution cancelled", { cancelled: true });
        signal?.addEventListener("abort", abortRun, { once: true });
        if (signal?.aborted) abortRun();

        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          watchdog?.stop();
          reject(
            new CodexRunError(config.codex.resolveExecutable ? codexSpawnMessage(error.code) : `Failed to start Codex: ${error.message}`, {
              launchCode:config.codex.resolveExecutable?error.code:undefined,
              outputPath,
              transcriptPath,
              metadataPath,
              stdoutTail,
              stderrTail
            })
          );
        });

        child.on("exit", (code) => {
          if (settled) return;
          watchdog?.stop();
          // Descendants can retain stdio after the CLI exits; do not wait forever.
          exitDrainTimer = setTimeout(() => completeProcess(code ?? 1), options.exitDrainMs ?? 250);
        });
        child.on("close", (code) => completeProcess(code ?? 1));
      }).catch((error) => { runError = error; return 1; }).finally(async () => {
        watchdog?.stop();
        signal?.removeEventListener("abort", abortRun);
        clearTimeout(completionTimer);
        clearTimeout(exitDrainTimer);
        if (child.killed && child.exitCode === null && child.signalCode === null) {
          await new Promise((resolve) => {
            const done = () => { clearTimeout(timer); child.removeListener("exit", done); resolve(); };
            const timer = setTimeout(done, options.cleanupTimeoutMs ?? 1000);
            child.once("exit", done);
          });
        }
        child.stdout.destroy();
        child.stderr.destroy();
        transcriptStream.end();
        await finished(transcriptStream);
      });

      const durationMs = Date.now() - startedAt;
      const output = await fsp.readFile(outputPath, "utf8").catch(() => "");
      const message = (terminal === "turn.completed" ? lastAgentMessage.trim() : "") || output.trim();

      const metadata = {
        runId,
        prompt,
        durationMs,
        exitCode,
        terminalEvent: terminal,
        turnAccepted,
        cleanupRequested,
        ...timeoutPolicy,
        ...(runError ? { launchCode:runError.details?.launchCode,timeoutType: runError.details?.timeoutType || "", cancelled: runError.details?.cancelled === true,
          limitMs: runError.details?.limitMs, idleForMs: runError.details?.idleForMs } : {}),
        command,
        args,
        threadId,
        workdir: config.codex.workdir,
        outputPath,
        transcriptPath,
        metadataPath
      };
      await fsp.writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

      if (runError || exitCode !== 0 || !message.trim()) {
        throw new CodexRunError(runError?.message || "Codex execution failed", {
          ...metadata,
          stdoutTail,
          stderrTail: cleanCodexCliNoise(stderrTail)
        });
      }

      return {
        ...metadata,
        message: message.trim()
      };
    }
  };
}
