import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

//#region src/token-store.ts
/**
* Resolve the harness home the same way the harness itself does: an explicit
* `$DSH_HOME`, then `~/.dsh`. Storing beside the harness's own state keeps the
* token with everything else a user would delete to reset a machine.
*/
function dshHome() {
	const configured = process.env["DSH_HOME"];
	if (configured !== void 0 && configured.trim() !== "") return configured;
	return join(homedir(), ".dsh");
}
function tokenPath() {
	return join(dshHome(), ".dsh-fish-token.json");
}
/**
* Persisted device-grant token.
*
* Written 0600 and never logged. It is a bearer credential for one account, so
* it is treated the way the harness treats every other secret: it lives outside
* any configuration file that might be synced or rendered in a UI.
*/
async function readToken(baseUrl) {
	try {
		const raw = await readFile(tokenPath(), "utf8");
		const parsed = JSON.parse(raw);
		if (typeof parsed.accessToken !== "string" || parsed.accessToken === "") return void 0;
		if (parsed.baseUrl !== baseUrl) return void 0;
		return parsed;
	} catch {
		return;
	}
}
async function writeToken(token) {
	const path = tokenPath();
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(token, null, 2)}\n`, {
		encoding: "utf8",
		mode: 384
	});
	await chmod(path, 384);
}
async function clearToken() {
	await rm(tokenPath(), { force: true });
}

//#endregion
//#region src/hub-client.ts
/** Client id this plugin presents to the hub's device-authorization endpoint. */
const CLIENT_ID = "dsh-hub-plugin";
/** Client id the `@dsh-fish/cli` binary presents for the same device grant. */
const CLI_CLIENT_ID = "dsh-fish-cli";
var HubError = class extends Error {
	constructor(message, code) {
		super(message);
		this.code = code;
		this.name = "HubError";
	}
};
/**
* HTTP client for one dsh.fish deployment.
*
* Reads are anonymous — browsing and resolving a plan never need an account, so
* a harness that has never signed in is still fully useful. The stored token is
* attached when present, which is what lets the hub attribute installs and,
* later, serve a user's private or unlisted artifacts.
*/
var HubClient = class {
	constructor(baseUrl, clientId = CLIENT_ID) {
		this.baseUrl = baseUrl;
		this.clientId = clientId;
	}
	async search(input) {
		const params = new URLSearchParams();
		if (input.query) params.set("q", input.query);
		if (input.kind) params.set("kind", input.kind);
		if (input.locale) params.set("locale", input.locale);
		params.set("limit", String(input.limit ?? 10));
		return this.request(`/api/v1/artifacts?${params.toString()}`);
	}
	async detail(artifactId, locale) {
		const params = new URLSearchParams();
		if (locale) params.set("locale", locale);
		const suffix = params.size > 0 ? `?${params.toString()}` : "";
		return this.request(`/api/v1/artifacts/${encodeURIComponent(artifactId)}${suffix}`);
	}
	/**
	* Resolve the install plan.
	*
	* `record` is only ever set on a real install, never on a lookup, so the
	* hub's install counter stays a count of installs.
	*/
	async installPlan(input) {
		const params = new URLSearchParams({
			profile: input.profile,
			record: String(input.record)
		});
		return this.request(`/api/v1/artifacts/${encodeURIComponent(input.artifactId)}/install-plan?${params.toString()}`);
	}
	async whoami() {
		return this.request("/api/v1/me");
	}
	/**
	* Read community ratings: the site's scale, the aggregate and distribution,
	* and the most recent reviews. Anonymous, like the rest of catalog reads.
	*/
	async reviews(input) {
		const params = new URLSearchParams();
		if (input.limit !== void 0) params.set("limit", String(input.limit));
		const suffix = params.size > 0 ? `?${params.toString()}` : "";
		return this.request(`/api/v1/artifacts/${encodeURIComponent(input.artifactId)}/reviews${suffix}`);
	}
	/**
	* Rate an artifact, replacing the caller's earlier rating if there is one.
	*
	* This is the one catalog write a device token may perform: a rating only
	* ever speaks for the account behind the token. The response is the same
	* read model the website renders, so the caller sees its own rating land in
	* the aggregate.
	*/
	async rate(input) {
		return this.request(`/api/v1/artifacts/${encodeURIComponent(input.artifactId)}/reviews/mine`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				rating: input.rating,
				...input.comment === void 0 ? {} : { comment: input.comment }
			})
		});
	}
	/** Step one of the device grant: ask for a code pair. */
	async requestDeviceCode() {
		return this.request("/api/auth/device/code", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_id: this.clientId,
				scope: "openid profile email"
			})
		});
	}
	/**
	* Step two: poll until the human approves in a browser.
	*
	* The interval is server-supplied and honours `slow_down` by backing off, as
	* RFC 8628 requires — a client that ignores it gets rate limited and the user
	* sees a login that mysteriously fails.
	*/
	async pollForToken(grant, signal) {
		let intervalMs = Math.max(1, grant.interval) * 1e3;
		const deadline = Date.now() + grant.expires_in * 1e3;
		while (Date.now() < deadline) {
			if (signal.aborted) throw new HubError("Login cancelled.", "ABORTED");
			await sleep(intervalMs, signal);
			const body = await (await fetch(`${this.baseUrl}/api/auth/device/token`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					grant_type: "urn:ietf:params:oauth:grant-type:device_code",
					device_code: grant.device_code,
					client_id: this.clientId
				}),
				signal
			})).json().catch(() => ({}));
			if (body.access_token) {
				const token = {
					accessToken: body.access_token,
					baseUrl: this.baseUrl,
					obtainedAt: (/* @__PURE__ */ new Date()).toISOString()
				};
				await writeToken(token);
				return token;
			}
			switch (body.error) {
				case "authorization_pending": break;
				case "slow_down":
					intervalMs += 5e3;
					break;
				case "access_denied": throw new HubError("You denied the request in the browser.", "ACCESS_DENIED");
				case "expired_token": throw new HubError("The code expired. Start the login again.", "EXPIRED");
				default: throw new HubError(body.error_description ?? "Device authorization failed.", "FAILED");
			}
		}
		throw new HubError("The code expired. Start the login again.", "EXPIRED");
	}
	/** Download one file the plan referenced, as text. */
	async fetchText(url, signal) {
		const response = await fetch(url, { signal });
		if (!response.ok) throw new HubError(`Could not download ${url} (${response.status}).`, "DOWNLOAD_FAILED");
		return response.text();
	}
	async request(path, init = {}) {
		const token = await readToken(this.baseUrl);
		const headers = new Headers(init.headers);
		if (token) headers.set("authorization", `Bearer ${token.accessToken}`);
		const response = await fetch(`${this.baseUrl}${path}`, {
			...init,
			headers
		});
		const body = await response.json().catch(() => ({}));
		if (!response.ok) {
			const failure = body.error;
			throw new HubError(failure?.message ?? `Request failed with ${response.status}.`, failure?.code ?? "HTTP_ERROR");
		}
		return body;
	}
};
function sleep(ms, signal) {
	return new Promise((resolve$1, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve$1();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new HubError("Login cancelled.", "ABORTED"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

//#endregion
//#region src/lockfile.ts
const LOCKFILE_VERSION = 1;
function lockKey(profile, artifactId) {
	return `${profile}:${artifactId}`;
}
function lockPath(home = dshHome()) {
	return join(home, ".dsh-fish-lock.json");
}
async function readLock(home = dshHome()) {
	try {
		const raw = await readFile(lockPath(home), "utf8");
		const parsed = JSON.parse(raw);
		if (parsed.version !== LOCKFILE_VERSION || typeof parsed.artifacts !== "object") return emptyLock();
		return parsed;
	} catch {
		return emptyLock();
	}
}
async function writeLock(lock, home = dshHome()) {
	const path = lockPath(home);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
}
async function upsertLocked(entry, home = dshHome()) {
	await writeLock({
		version: LOCKFILE_VERSION,
		artifacts: {
			...(await readLock(home)).artifacts,
			[lockKey(entry.profile, entry.artifactId)]: entry
		}
	}, home);
}
async function removeLocked(profile, artifactId, home = dshHome()) {
	const lock = await readLock(home);
	const key = lockKey(profile, artifactId);
	const existing = lock.artifacts[key];
	if (existing === void 0) return void 0;
	const { [key]: _removed,...rest } = lock.artifacts;
	await writeLock({
		version: LOCKFILE_VERSION,
		artifacts: rest
	}, home);
	return existing;
}
function listLocked(lock, profile) {
	const entries = Object.values(lock.artifacts);
	return [...profile === void 0 ? entries : entries.filter((entry) => entry.profile === profile)].sort((a, b) => {
		const byProfile = a.profile.localeCompare(b.profile);
		return byProfile !== 0 ? byProfile : a.artifactId.localeCompare(b.artifactId);
	});
}
function emptyLock() {
	return {
		version: LOCKFILE_VERSION,
		artifacts: {}
	};
}

//#endregion
//#region src/profile.ts
/**
* Which profile does `current` mean?
*
* A plugin process inherits two things it could mistake for that answer, and
* neither is authoritative on its own:
*
* - `$DSH_PROFILE`. The launcher does not export it into the harness process.
*   It is contributed to *model shell calls* by `@deepseek-ai/dsh-shell-env`,
*   rebuilt per call from the `profileContext` service. So a value present in
*   this process came from a parent shell — a stale fact about some other
*   harness, not the one running here.
* - `--profile` in `process.argv`. Real, but only for the explicit form. The
*   `dsh web` shorthand carries no flag at all.
*
* The authoritative signal is the host's own `profileContext` service, which
* `runProfile` provides with the name it actually mounted. It is asked first;
* the process-environment and argv chains remain for the paths that construct
* an installer outside a booted host (the CLI, and tests).
*/
function profileFromArgv(argv) {
	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (token === void 0) continue;
		if (token === "--profile" || token === "-p") {
			const next = argv[index + 1];
			if (next !== void 0 && next !== "" && !next.startsWith("-")) return next;
			continue;
		}
		if (token.startsWith("--profile=")) {
			const value = token.slice(10).trim();
			if (value !== "") return value;
		}
	}
}
function resolveProfile(configured, signals = {}) {
	if (configured !== "current" && configured.trim() !== "") return configured.trim();
	const contextName = signals.profileContext?.trim();
	if (contextName !== void 0 && contextName !== "") return contextName;
	const fromArgv = profileFromArgv(signals.argv ?? process.argv);
	if (fromArgv !== void 0) return fromArgv;
	const fromEnv = (signals.env ?? process.env)["DSH_PROFILE"]?.trim();
	if (fromEnv !== void 0 && fromEnv !== "") return fromEnv;
	return "web";
}
/**
* The one profile the launcher reserves for the Electron application.
*
* `dsh plugin --profile desktop …` is refused there, so an install aimed at it
* from a terminal cannot succeed and must not be attempted.
*/
const ELECTRON_MANAGED_PROFILE = "desktop";
function isElectronManagedProfile(profile) {
	return profile.trim().toLowerCase() === ELECTRON_MANAGED_PROFILE;
}

//#endregion
//#region src/installer.ts
const defaultRun = promisify(execFile);
var InstallRefused = class extends Error {
	constructor(message, code) {
		super(message);
		this.code = code;
		this.name = "InstallRefused";
	}
};
/**
* The target profile belongs to the Electron application, which refuses
* package operations from a terminal. Distinct from a package-manager failure
* because nothing was attempted and nothing about the plugin is wrong.
*/
const PROFILE_MANAGED_ELSEWHERE = "PROFILE_MANAGED_ELSEWHERE";
/**
* Executes an install plan on this machine.
*
* The plan is authored by the hub's domain layer, but every decision about
* *whether* to run a step is made here, on the machine that bears the
* consequences. In particular, a plan carrying a build allowance is refused
* unless the caller passed explicit confirmation: pnpm running a package's
* `prepare` script is arbitrary code execution at install time, outside
* whatever sandbox the agent itself runs under, and an agent must not grant
* that silently on a user's behalf.
*
* Successful applies are recorded in `$DSH_HOME/.dsh-fish-lock.json` so list,
* remove and update can reverse or refresh what was written — the plan itself
* only knows how to add.
*/
var PlanInstaller = class {
	constructor(client, profile, host = {}) {
		this.client = client;
		this.profile = profile;
		this.host = host;
	}
	/**
	* Refuse a profile this process cannot manage.
	*
	* The launcher reserves `desktop` for the Electron carrier: `dsh plugin
	* --profile desktop …` exits non-zero in any other process. That fence applies
	* to the *spawned launcher*, not to the harness itself — the running process
	* owns a `PluginManager` that manages its own profile regardless of which one
	* that is. So this refusal is only correct when the launcher is the transport;
	* a host that supplied an in-process manager has already answered the question.
	*
	* @throws {InstallRefused} with {@link PROFILE_MANAGED_ELSEWHERE}.
	*/
	assertAddressable() {
		if (this.host.packages !== void 0) return;
		if (!isElectronManagedProfile(this.profile)) return;
		throw new InstallRefused(`Profile "${this.profile}" can only be managed by the DeepSeek Harness Desktop application itself, and this process has no in-process package manager to do it with. Install this artifact from the Desktop app, or use a harness booted with a profile a terminal launcher owns, such as "web".`, PROFILE_MANAGED_ELSEWHERE);
	}
	/**
	* Replace this plugin in the running profile with `spec`.
	*
	* `installBundle`/`dsh plugin add` refuse a package whose name is already a
	* profile dependency, without consulting the requested version: DSH 0.2.1
	* raises `already-installed` whenever the name is present and the profile has
	* HMR. That makes an upgrade impossible through the add path alone, which is
	* exactly what this method is for. Removal first clears the name, so the add
	* is an install rather than a conflict.
	*
	* The profile is briefly without the plugin between the two calls. That is
	* unavoidable through this API and is the same window a user gets by removing
	* and re-adding by hand; the alternative — leaving the old version in place —
	* means "check for updates" can never do anything.
	*
	* @param spec - package spec to install.
	* @param signal - cancellation.
	* @returns the applied step, reported as the replacement it is.
	*/
	async updateSelf(spec = "@dsh-fish/hub", signal = AbortSignal.timeout(5 * 6e4)) {
		const name = packageNameFromSpec(spec);
		const installed = await this.dependencyNames();
		if (name !== void 0 && installed.has(name)) await this.removePackage(name, signal);
		return (await this.addPackage({
			type: "add-package",
			spec
		}, signal)).step;
	}
	async apply(plan, options) {
		this.assertAddressable();
		if (plan.steps.some((step) => step.type === "add-package" && step["requiresBuildAllowance"] === true) && !options.allowBuildScripts) throw new InstallRefused("This artifact builds from source at install time, which runs its code on this machine outside the agent sandbox. Re-run with allowBuildScripts: true only if the user has seen the source and agreed.", "BUILD_ALLOWANCE_REQUIRED");
		const applied = [];
		const credentials = [];
		const files = [];
		const rows = [];
		const packages = [];
		for (const step of plan.steps) switch (step.type) {
			case "add-package": {
				const result = await this.addPackage(step, options.signal);
				applied.push(result.step);
				if (result.locked) packages.push(result.locked);
				break;
			}
			case "write-file": {
				const result = await this.writePlanFile(step, options.signal);
				applied.push(result.step);
				files.push(result.relativeToHome);
				break;
			}
		}
		await upsertLocked({
			artifactId: plan.artifactId,
			kind: plan.kind,
			profile: this.profile,
			installedAt: (this.host.now?.() ?? /* @__PURE__ */ new Date()).toISOString(),
			files,
			rows,
			packages
		}, this.home());
		return {
			artifactId: plan.artifactId,
			steps: applied,
			credentialsNeeded: credentials,
			restartRequired: applied.some((step) => step.applied)
		};
	}
	async list() {
		return listLocked(await readLock(this.home()), this.profile);
	}
	async remove(artifactId, options) {
		this.assertAddressable();
		const existing = await removeLocked(this.profile, artifactId, this.home());
		if (existing === void 0) throw new InstallRefused(`Nothing installed as ${artifactId} in profile ${this.profile}.`, "NOT_INSTALLED");
		const applied = [];
		for (const pkg of existing.packages) applied.push(await this.removePackage(pkg.name, options.signal));
		for (const rowId of existing.rows) applied.push(await this.removePatchRow(rowId));
		for (const relativePath of existing.files) applied.push(await this.removeFile(relativePath));
		return {
			artifactId,
			steps: applied,
			restartRequired: applied.some((step) => step.applied)
		};
	}
	async addPackage(step, signal) {
		const spec = String(step["spec"]);
		const before = await this.dependencyNames();
		if (this.host.packages !== void 0) {
			const change = await this.host.packages.add(spec, signal);
			if (change.exitCode !== 0) throw new InstallRefused(`The harness package manager could not install ${spec}: ${change.output.trim().slice(0, 1e3) || `exit status ${change.exitCode}`}`, "PACKAGE_INSTALL_FAILED");
			const name = [...await this.dependencyNames()].filter((name$1) => !before.has(name$1))[0] ?? packageNameFromSpec(spec) ?? spec;
			return {
				step: {
					summary: `Installed ${spec} into the running harness profile`,
					applied: true,
					detail: change.output.trim().slice(0, 2e3)
				},
				locked: {
					spec,
					name
				}
			};
		}
		const args = [
			"plugin",
			"--profile",
			this.profile,
			"add",
			spec
		];
		try {
			const { stdout, stderr } = await this.run("dsh", args, signal);
			const name = [...await this.dependencyNames()].filter((name$1) => !before.has(name$1))[0] ?? packageNameFromSpec(spec) ?? spec;
			return {
				step: {
					summary: `dsh ${args.join(" ")}`,
					applied: true,
					detail: (stdout || stderr).trim().slice(0, 2e3)
				},
				locked: {
					spec,
					name
				}
			};
		} catch (error) {
			throw new InstallRefused(`\`dsh ${args.join(" ")}\` failed: ${describeRun(error)}`, "PACKAGE_INSTALL_FAILED");
		}
	}
	async removePackage(name, signal) {
		if (this.host.packages !== void 0) {
			const change = await this.host.packages.remove(name, signal);
			if (change.exitCode !== 0) throw new InstallRefused(`The harness package manager could not remove ${name}: ${change.output.trim().slice(0, 1e3) || `exit status ${change.exitCode}`}`, "PACKAGE_REMOVE_FAILED");
			return {
				summary: `Removed ${name} from the running harness profile`,
				applied: true,
				detail: change.output.trim().slice(0, 2e3)
			};
		}
		const args = [
			"plugin",
			"--profile",
			this.profile,
			"remove",
			name
		];
		try {
			const { stdout, stderr } = await this.run("dsh", args, signal);
			return {
				summary: `dsh ${args.join(" ")}`,
				applied: true,
				detail: (stdout || stderr).trim().slice(0, 2e3)
			};
		} catch (error) {
			throw new InstallRefused(`\`dsh ${args.join(" ")}\` failed: ${describeRun(error)}`, "PACKAGE_REMOVE_FAILED");
		}
	}
	async writePlanFile(step, signal) {
		const relativePath = String(step["relativePath"]);
		const target = safeJoin(step["root"] === "profile" ? this.profileDir() : this.home(), relativePath);
		const contents = await (this.host.fetchText ?? ((url, abort) => this.client.fetchText(url, abort)))(String(step["downloadUrl"]), signal);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, contents, "utf8");
		return {
			step: {
				summary: `Wrote ${relativePath}`,
				applied: true
			},
			relativeToHome: toPosix(relative(this.home(), target))
		};
	}
	async removeFile(relativePath) {
		await rm(safeJoin(this.home(), relativePath), { force: true });
		return {
			summary: `Removed ${relativePath}`,
			applied: true
		};
	}
	async removePatchRow(rowId) {
		const patchPath = join(this.profileDir(), "cordis.patch.yml");
		const existing = await readText(patchPath);
		const marker = `# dsh-hub:${rowId}`;
		if (!existing.includes(marker)) return {
			summary: `Row ${rowId} already absent`,
			applied: false
		};
		const next = stripMarkedBlock(existing, marker);
		await writeFile(patchPath, next === "" ? "" : `${next}\n`, "utf8");
		return {
			summary: `Removed row ${rowId} from the profile patch`,
			applied: true
		};
	}
	async dependencyNames() {
		try {
			const raw = await readFile(join(this.profileDir(), "package.json"), "utf8");
			const parsed = JSON.parse(raw);
			return new Set(Object.keys(parsed.dependencies ?? {}));
		} catch {
			return /* @__PURE__ */ new Set();
		}
	}
	async run(file, args, signal) {
		if (this.host.run) return this.host.run(file, args, { signal });
		return defaultRun(file, [...args], {
			signal,
			maxBuffer: 4 * 1024 * 1024,
			encoding: "utf8"
		});
	}
	home() {
		return this.host.home ?? dshHome();
	}
	profileDir() {
		return join(this.home(), "profiles", this.profile);
	}
};
/** Refuse a path that escapes its root — a plan is remote input. */
function safeJoin(root, relativePath) {
	const target = resolve(root, normalize(relativePath));
	const fenced = resolve(root);
	if (target !== fenced && !target.startsWith(`${fenced}${sep}`)) throw new InstallRefused(`Refusing to write outside ${fenced}: ${relativePath}`, "PATH_ESCAPE");
	return target;
}
/**
* Best-effort package name from a specifier, used when the profile manifest
* did not gain a new dependency key (re-install of something already present).
*/
function packageNameFromSpec(spec) {
	if (spec.startsWith("github:")) {
		const repo = spec.slice(7).split("#")[0]?.split("/")[1];
		return repo === void 0 || repo === "" ? void 0 : repo;
	}
	if (spec.startsWith("@")) {
		const rest = spec.slice(1);
		const cut$1 = rest.lastIndexOf("@");
		return cut$1 <= 0 ? spec : `@${rest.slice(0, cut$1)}`;
	}
	const cut = spec.lastIndexOf("@");
	return cut <= 0 ? spec : spec.slice(0, cut);
}
function stripMarkedBlock(existing, marker) {
	const lines = existing.split("\n");
	const start = lines.findIndex((line) => line.trim() === marker);
	if (start < 0) return existing.trimEnd();
	let end = start + 1;
	while (end < lines.length && !lines[end].startsWith("# dsh-hub:")) end += 1;
	const from = start > 0 && lines[start - 1] === "" ? start - 1 : start;
	lines.splice(from, end - from);
	return lines.join("\n").trimEnd();
}
function toPosix(path) {
	return path.split(sep).join("/");
}
async function readText(path) {
	try {
		return await readFile(path, "utf8");
	} catch {
		return "";
	}
}
/**
* Explain a failed launcher invocation.
*
* `dsh` is resolved through `PATH` and nowhere else — a desktop harness ships
* its own launcher under a versioned runtime directory, so a hardcoded
* `/usr/local/bin/dsh` would run a different version than the one that booted
* this profile. When the lookup fails, the searched `PATH` is the whole
* diagnosis, so it travels with the error.
*/
function describeRun(error) {
	if (isNotFound(error)) return `\`dsh\` is not on PATH. Searched: ${process.env["PATH"] ?? "(PATH unset)"}`;
	return describe(error);
}
function isNotFound(error) {
	if (!error || typeof error !== "object" || !("code" in error)) return false;
	return error.code === "ENOENT";
}
function describe(error) {
	if (error && typeof error === "object" && "stderr" in error) {
		const stderr = String(error.stderr).trim();
		if (stderr !== "") return stderr.slice(0, 1e3);
	}
	return error instanceof Error ? error.message : String(error);
}

//#endregion
//#region src/review-text.ts
/** Width of one distribution bar, in characters. */
const BAR_WIDTH = 20;
/**
* Plain-text rendering of community ratings, shared by the hub plugin's tool
* output and the CLI. An agent reads this verbatim, so it carries the scale,
* the aggregate, the distribution and the comments — never a bare average the
* reader has to interpret on its own.
*/
function renderArtifactReviews(reviews) {
	const { summary } = reviews;
	if (summary.count === 0 || summary.average === null) return `No ratings yet for ${reviews.artifactId}.`;
	const lines = [`${summary.average.toFixed(1)} / ${reviews.scale.max} from ${summary.count} rating(s):`];
	for (let star = reviews.scale.max; star >= reviews.scale.min; star -= 1) {
		const n = summary.distribution[star - 1] ?? 0;
		const width = Math.round(n / summary.count * BAR_WIDTH);
		lines.push(`${star} ★ ${"█".repeat(width)}${"·".repeat(BAR_WIDTH - width)} ${n}`);
	}
	const comments = reviews.items.filter((item) => item.comment !== void 0);
	if (comments.length > 0) {
		lines.push("", "Recent comments:");
		for (const item of comments) lines.push(`${item.author.name} — ${item.rating} ★`, `    ${item.comment}`);
	}
	return lines.join("\n");
}

//#endregion
export { dshHome as C, clearToken as S, writeToken as T, upsertLocked as _, packageNameFromSpec as a, HubClient as b, isElectronManagedProfile as c, LOCKFILE_VERSION as d, listLocked as f, removeLocked as g, readLock as h, PlanInstaller as i, profileFromArgv as l, lockPath as m, InstallRefused as n, safeJoin as o, lockKey as p, PROFILE_MANAGED_ELSEWHERE as r, ELECTRON_MANAGED_PROFILE as s, renderArtifactReviews as t, resolveProfile as u, CLIENT_ID as v, readToken as w, HubError as x, CLI_CLIENT_ID as y };