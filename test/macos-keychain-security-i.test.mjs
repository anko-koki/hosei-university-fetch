import assert from "node:assert/strict";
import test from "node:test";

import {
  KEYCHAIN_MAX_INTERACTIVE_LINE_BYTES,
  KEYCHAIN_MAX_PASSWORD_BYTES,
  buildSecurityAddCommand,
  classifyKeychainError,
  deleteCredentials,
  formatSecurityInteractiveArg,
  getAuthStatus,
  loadCredentials,
  parseKeychainAccountOutput,
  parseKeychainPasswordOutput,
  saveCredentials,
} from "../src/core/keychain.mjs";
import { UniversityFetchError } from "../src/core/schema.mjs";

const BASE_OPTIONS = Object.freeze({
  backend: "keychain",
  platform: "darwin",
  env: { PATH: "/usr/bin:/bin", HOME: "/fake/home" },
  runtimeConfig: {},
});

function spawnResult({ status = 0, stdout = "", stderr = "", error, signal } = {}) {
  const result = { status, stdout, stderr };
  if (error !== undefined) result.error = error;
  if (signal !== undefined) result.signal = signal;
  return result;
}

function makeExecError({
  status,
  stderr = "",
  message = "security failed",
  code,
  signal,
  killed,
} = {}) {
  const err = new Error(message);
  if (status !== undefined) err.status = status;
  if (stderr !== undefined) err.stderr = stderr;
  if (code !== undefined) err.code = code;
  if (signal !== undefined) err.signal = signal;
  if (killed !== undefined) err.killed = killed;
  return err;
}

function serializedError(err) {
  return JSON.stringify({
    name: err?.name,
    code: err?.code,
    message: err?.message,
    details: err?.details,
    json: typeof err?.toJSON === "function" ? err.toJSON() : undefined,
  });
}

test("macOS keychain save uses /usr/bin/security -i with UTF-8 hex password solely on stdin", () => {
  const password = "p@ss word \"'\\$#;=日本語";
  const hexPassword = Buffer.from(password, "utf8").toString("hex");
  const calls = [];
  let saved = false;
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (args[0] === "find-generic-password") {
      if (saved) {
        return spawnResult({ status: 0, stdout: '    "acct"<blob>="student-01"\n' });
      }
      return spawnResult({
        status: 44,
        stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
      });
    }
    saved = true;
    return spawnResult({ status: 0 });
  };

  const savedResult = saveCredentials("webclass", "student-01", password, {
    ...BASE_OPTIONS,
    env: { PATH: "/usr/bin:/bin", HOME: "/fake/home", SECRET_PARENT_ENV: "ENV_CANARY" },
    spawn,
  });
  assert.deepEqual(savedResult, {
    source: "webclass",
    username: "student-01",
    stored: true,
    backend: "keychain",
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].bin, "/usr/bin/security");
  assert.deepEqual(calls[0].args, ["find-generic-password", "-s", "university-fetch:webclass"]);
  assert.equal(calls[0].args.includes("-w"), false);
  assert.equal(calls[1].bin, "/usr/bin/security");
  assert.deepEqual(calls[1].args, ["-i"]);
  assert.equal(calls[1].opts.shell, false);
  assert.equal(calls[1].opts.encoding, "utf8");
  assert.equal(calls[1].opts.timeout, 10000);
  assert.ok(calls[1].opts.killSignal);
  assert.equal(calls[1].opts.env.SECRET_PARENT_ENV, undefined);
  assert.equal(calls[1].opts.env.HOME, "/fake/home");
  assert.equal(
    calls[1].opts.input,
    `add-generic-password -U -s university-fetch:webclass -a student-01 -X ${hexPassword}\n`
  );
  assert.equal(calls[1].opts.input.includes(password), false);
  assert.deepEqual(calls[2].args, ["find-generic-password", "-s", "university-fetch:webclass"]);
  for (const call of calls) {
    const argv = call.args.join(" ");
    assert.equal(argv.includes(password), false);
    assert.equal(argv.includes(hexPassword), false);
  }
});

test("formatSecurityInteractiveArg and buildSecurityAddCommand safely quote special usernames", () => {
  assert.equal(formatSecurityInteractiveArg("student-01"), "student-01");
  assert.equal(formatSecurityInteractiveArg("user:name@example.com"), "user:name@example.com");

  const usernames = [
    "probe user",
    'probe"q"uote',
    "probe'single",
    "probe\\back\\slash",
    "p$`#;=&|<>()*?~![]{}",
    "利用者テスト",
  ];
  for (const username of usernames) {
    const formatted = formatSecurityInteractiveArg(username);
    assert.ok(formatted.startsWith('"') && formatted.endsWith('"'), formatted);
    const expectedInner = username.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    assert.equal(formatted, `"${expectedInner}"`);
    assert.equal(/[\x00-\x1f\x7f]/.test(formatted), false);
    assert.equal(formatted.includes("\n"), false);

    const command = buildSecurityAddCommand({
      service: "university-fetch:moodle",
      username,
      password: "synthetic-password",
    });
    assert.ok(command.startsWith("add-generic-password -U -s university-fetch:moodle -a "));
    assert.ok(command.endsWith(` -X ${Buffer.from("synthetic-password", "utf8").toString("hex")}\n`));
    assert.ok(command.includes(`-a ${formatted} `));
    assert.equal(command.includes("synthetic-password"), false);
  }

  assert.throws(() => formatSecurityInteractiveArg("bad\nuser"), { code: "INVALID_ARGUMENT" });
  assert.throws(() => formatSecurityInteractiveArg("bad\tuser"), { code: "INVALID_ARGUMENT" });
  assert.throws(() => formatSecurityInteractiveArg("bad\0user"), { code: "INVALID_ARGUMENT" });
});

test("macOS keychain password length is capped by UTF-8 bytes before any subprocess runs", () => {
  let calls = 0;
  const spawn = () => {
    calls += 1;
    return spawnResult();
  };
  const maxPassword = "a".repeat(KEYCHAIN_MAX_PASSWORD_BYTES);
  assert.equal(Buffer.byteLength(maxPassword, "utf8"), KEYCHAIN_MAX_PASSWORD_BYTES);
  assert.throws(
    () =>
      saveCredentials("webclass", "student-01", `${maxPassword}b`, {
        ...BASE_OPTIONS,
        spawn,
      }),
    (err) =>
      err instanceof UniversityFetchError &&
      err.code === "INVALID_ARGUMENT" &&
      err.details.backend === "keychain"
  );
  assert.equal(calls, 0);

  const multibyteOver = "あ".repeat(Math.floor(KEYCHAIN_MAX_PASSWORD_BYTES / 3) + 1);
  assert.ok(Buffer.byteLength(multibyteOver, "utf8") > KEYCHAIN_MAX_PASSWORD_BYTES);
  assert.throws(
    () =>
      saveCredentials("moodle", "student-01", multibyteOver, {
        ...BASE_OPTIONS,
        spawn,
      }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.throws(
    () =>
      buildSecurityAddCommand({
        service: "university-fetch:moodle",
        username: "student-01",
        password: `${maxPassword}x`,
      }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.equal(calls, 0);
});

test("username change stores the new item first and deletes the old account only after success", () => {
  const calls = [];
  let deletedOld = false;
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (args[0] === "find-generic-password") {
      if (deletedOld) {
        return spawnResult({ status: 0, stdout: '    "acct"<blob>="new-user"\n' });
      }
      return spawnResult({ status: 0, stdout: '    "acct"<blob>="old-user"\n' });
    }
    if (args[0] === "-i") {
      assert.deepEqual(args, ["-i"]);
      return spawnResult({ status: 0 });
    }
    if (args[0] === "delete-generic-password") {
      deletedOld = true;
      return spawnResult({ status: 0, stdout: "", stderr: "password has been deleted.\n" });
    }
    return spawnResult({ status: 1, stderr: "unexpected command" });
  };

  const saved = saveCredentials("moodle", "new-user", "synthetic-pw", {
    ...BASE_OPTIONS,
    spawn,
  });
  assert.deepEqual(saved, {
    source: "moodle",
    username: "new-user",
    stored: true,
    backend: "keychain",
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0].args, ["find-generic-password", "-s", "university-fetch:moodle"]);
  assert.deepEqual(calls[1].args, ["-i"]);
  assert.ok(calls[1].opts.input.includes("-a new-user -X "));
  assert.deepEqual(calls[2].args, [
    "delete-generic-password",
    "-s",
    "university-fetch:moodle",
    "-a",
    "old-user",
  ]);
  assert.deepEqual(calls[3].args, ["find-generic-password", "-s", "university-fetch:moodle"]);
});

test("username change parses hex-encoded existing accounts and ignores not_found cleanup", () => {
  const encodedOld = Buffer.from("旧ユーザー", "utf8").toString("hex");
  const calls = [];
  let deleteAttempted = false;
  const spawn = (bin, args) => {
    calls.push({ bin, args });
    if (args[0] === "find-generic-password") {
      if (deleteAttempted) {
        return spawnResult({ status: 0, stdout: '"acct"<blob>="new-user"\n' });
      }
      return spawnResult({
        status: 0,
        stdout: `    "acct"<blob>=0x${encodedOld}  "old"\n`,
      });
    }
    if (args[0] === "-i") return spawnResult({ status: 0 });
    if (args[0] === "delete-generic-password") {
      deleteAttempted = true;
      return spawnResult({
        status: 44,
        stderr: "The specified item could not be found in the keychain.",
      });
    }
    return spawnResult({ status: 1, stderr: "unexpected" });
  };

  const saved = saveCredentials("webclass", "new-user", "synthetic-pw", {
    ...BASE_OPTIONS,
    spawn,
  });
  assert.equal(saved.username, "new-user");
  const deleteCall = calls.find((call) => call.args[0] === "delete-generic-password");
  assert.deepEqual(deleteCall.args, [
    "delete-generic-password",
    "-s",
    "university-fetch:webclass",
    "-a",
    "旧ユーザー",
  ]);
  assert.equal(calls.filter((call) => call.args[0] === "find-generic-password").length, 2);
});

test("same username update does not issue a delete command", () => {
  const calls = [];
  const spawn = (bin, args) => {
    calls.push({ bin, args });
    if (args[0] === "find-generic-password") {
      return spawnResult({ status: 0, stdout: '"acct"<blob>="student-01"\n' });
    }
    return spawnResult({ status: 0 });
  };
  saveCredentials("webclass", "student-01", "synthetic-pw", {
    ...BASE_OPTIONS,
    spawn,
  });
  assert.equal(calls.some((call) => call.args[0] === "delete-generic-password"), false);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].args[0], "find-generic-password");
  assert.equal(calls[1].args[0], "-i");
  assert.equal(calls[2].args[0], "find-generic-password");
});

test("save failure never deletes the old account and never exposes secrets or raw stderr", () => {
  const secret = "SYNTHETIC_SECRET_VALUE";
  const hexSecret = Buffer.from(secret, "utf8").toString("hex");
  for (const saveResult of [
    spawnResult({ status: 0, stderr: `security: simulated failure ${secret} ${hexSecret}` }),
    spawnResult({ status: 2, stderr: `security: simulated failure ${secret}` }),
    spawnResult({
      status: null,
      stderr: `security: User interaction is not allowed ${secret}`,
    }),
  ]) {
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      if (args[0] === "find-generic-password") {
        return spawnResult({ status: 0, stdout: '"acct"<blob>="old-user"\n' });
      }
      if (args[0] === "-i") return saveResult;
      return spawnResult({ status: 0 });
    };
    assert.throws(
      () =>
        saveCredentials("moodle", "new-user", secret, {
          ...BASE_OPTIONS,
          spawn,
        }),
      (err) => {
        assert.ok(err instanceof UniversityFetchError);
        assert.ok(
          err.code === "CREDENTIAL_STORE_FAILED" ||
            err.code === "CREDENTIAL_BACKEND_UNAVAILABLE"
        );
        assert.equal(typeof err.details.reason, "string");
        const text = serializedError(err);
        assert.equal(text.includes(secret), false);
        assert.equal(text.includes(hexSecret), false);
        assert.equal(text.includes("simulated failure"), false);
        assert.equal(text.includes("User interaction is not allowed"), false);
        return true;
      }
    );
    assert.equal(calls.some((call) => call.args[0] === "delete-generic-password"), false);
    assert.equal(calls.filter((call) => call.args[0] === "-i").length, 1);
  }

  // A synchronously thrown spawn error is also sanitized and never triggers delete.
  const calls = [];
  const throwingSpawn = (bin, args) => {
    calls.push({ bin, args });
    if (args[0] === "find-generic-password") {
      return spawnResult({ status: 0, stdout: '"acct"<blob>="old-user"\n' });
    }
    throw new Error(`raw spawn failure ${secret}`);
  };
  assert.throws(
    () =>
      saveCredentials("moodle", "new-user", secret, {
        ...BASE_OPTIONS,
        spawn: throwingSpawn,
      }),
    (err) => {
      assert.equal(err.code, "CREDENTIAL_STORE_FAILED");
      const text = serializedError(err);
      assert.equal(text.includes(secret), false);
      assert.equal(text.includes("raw spawn failure"), false);
      return true;
    }
  );
  assert.equal(calls.some((call) => call.args[0] === "delete-generic-password"), false);
});

test("lookup failures before saving are classified and never mutate Keychain", () => {
  const cases = [
    {
      reason: "keychain_locked",
      code: "CREDENTIAL_BACKEND_UNAVAILABLE",
      result: spawnResult({
        status: 36,
        stderr: "security: SecKeychainSearchCopyNext: User interaction is not allowed.",
      }),
    },
    {
      reason: "permission_denied",
      code: "CREDENTIAL_BACKEND_UNAVAILABLE",
      result: spawnResult({ status: 128, stderr: "security: permission denied" }),
    },
    {
      reason: "timeout",
      code: "CREDENTIAL_BACKEND_UNAVAILABLE",
      result: spawnResult({ status: null, signal: "SIGKILL", stderr: "" }),
    },
    {
      reason: "binary_not_found",
      code: "CREDENTIAL_BACKEND_UNAVAILABLE",
      result: spawnResult({
        status: null,
        error: Object.assign(new Error("spawn /usr/bin/security ENOENT SYNTHETIC_LEAK"), {
          code: "ENOENT",
        }),
      }),
    },
    {
      reason: "execution_failed",
      code: "CREDENTIAL_STORE_FAILED",
      result: spawnResult({ status: 1, stderr: "security: generic failure SYNTHETIC_LEAK" }),
    },
  ];
  for (const { reason, code, result } of cases) {
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return result;
    };
    assert.throws(
      () =>
        saveCredentials("webclass", "new-user", "synthetic-pw", {
          ...BASE_OPTIONS,
          spawn,
        }),
      (err) => {
        assert.equal(err.code, code);
        assert.equal(err.details.reason, reason);
        assert.equal(err.details.source, "webclass");
        assert.equal(err.details.backend, "keychain");
        const text = serializedError(err);
        assert.equal(text.includes("SYNTHETIC_LEAK"), false);
        assert.equal(text.includes("synthetic-pw"), false);
        return true;
      }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0], "find-generic-password");
  }
});

test("unsafe or unreadable existing account metadata is rejected before writing a new entry", () => {
  for (const stdout of [
    '"acct"<blob>="-leading-dash"\n',
    `"acct"<blob>=0x${Buffer.from("bad\u0000account", "utf8").toString("hex")}\n`,
    "",
    '"svce"<blob>="not-an-account-line"\n',
    '"acct"<blob>=0x123\n',
  ]) {
    const calls = [];
    const spawn = (bin, args) => {
      calls.push({ bin, args });
      if (args[0] === "find-generic-password") {
        return spawnResult({ status: 0, stdout });
      }
      return spawnResult({ status: 0 });
    };
    assert.throws(
      () =>
        saveCredentials("webclass", "new-user", "synthetic-pw", {
          ...BASE_OPTIONS,
          spawn,
        }),
      (err) => {
        assert.equal(err.code, "CREDENTIAL_STORE_FAILED");
        assert.equal(err.details.reason, "invalid_existing_metadata");
        return true;
      }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0], "find-generic-password");
    assert.equal(calls.some((call) => call.args[0] === "-i"), false);
    assert.equal(calls.some((call) => call.args[0] === "delete-generic-password"), false);
  }
});

test("classifyKeychainError distinguishes not_found, locked, permission, timeout, binary missing, and execution failure", () => {
  assert.deepEqual(classifyKeychainError(null), { unavailable: false, reason: "not_found" });
  assert.deepEqual(classifyKeychainError(makeExecError({ status: 44 })), {
    unavailable: false,
    reason: "not_found",
  });
  assert.deepEqual(
    classifyKeychainError(makeExecError({ status: 1, stderr: "The specified item could not be found in the keychain." })),
    { unavailable: false, reason: "not_found" }
  );
  assert.deepEqual(classifyKeychainError(null, { status: 44, stderr: "" }), {
    unavailable: false,
    reason: "not_found",
  });
  assert.deepEqual(classifyKeychainError(makeExecError({ code: "ENOENT" })), {
    unavailable: true,
    reason: "binary_not_found",
  });
  assert.deepEqual(classifyKeychainError(makeExecError({ code: "ETIMEDOUT" })), {
    unavailable: true,
    reason: "timeout",
  });
  assert.deepEqual(classifyKeychainError(makeExecError({ killed: true })), {
    unavailable: true,
    reason: "timeout",
  });
  assert.deepEqual(classifyKeychainError(null, { status: null, signal: "SIGKILL", stderr: "" }), {
    unavailable: true,
    reason: "timeout",
  });
  assert.deepEqual(classifyKeychainError(makeExecError({ status: 36 })), {
    unavailable: true,
    reason: "keychain_locked",
  });
  for (const stderr of [
    "User interaction is not allowed",
    "-25308",
    "errSecInteractionNotAllowed",
    "The login keychain is locked",
  ]) {
    assert.deepEqual(classifyKeychainError(makeExecError({ status: 1, stderr })), {
      unavailable: true,
      reason: "keychain_locked",
    });
  }
  for (const [errLike, opts] of [
    [makeExecError({ code: "EACCES" }), undefined],
    [makeExecError({ code: "EPERM" }), undefined],
    [null, { status: 128, stderr: "denied" }],
    [makeExecError({ status: 1, stderr: "User canceled" }), undefined],
    [makeExecError({ status: 1, stderr: "err -128" }), undefined],
    [makeExecError({ status: 1, stderr: "errSecUserCanceled" }), undefined],
    [makeExecError({ status: 1, stderr: "errSecAuthFailed" }), undefined],
    [makeExecError({ status: 1, stderr: "-25293" }), undefined],
    [makeExecError({ status: 1, stderr: "permission denied" }), undefined],
    [makeExecError({ status: 1, stderr: "access was denied" }), undefined],
    [makeExecError({ status: 1, stderr: "not authorized" }), undefined],
  ]) {
    assert.deepEqual(classifyKeychainError(errLike, opts), {
      unavailable: true,
      reason: "permission_denied",
    });
  }
  assert.deepEqual(classifyKeychainError(makeExecError({ status: 1, stderr: "generic failure" })), {
    unavailable: true,
    reason: "execution_failed",
  });
});

test("parseKeychainAccountOutput handles quoted, quoted-with-quotes, hex, and invalid blobs", () => {
  assert.equal(parseKeychainAccountOutput('    "acct"<blob>="alice"\n'), "alice");
  assert.equal(parseKeychainAccountOutput('    "acct"<blob>="probe "q"uote"\n'), 'probe "q"uote');
  assert.equal(
    parseKeychainAccountOutput(
      `    "acct"<blob>=0x${Buffer.from("利用者テスト", "utf8").toString("hex")}  "printable"\n`
    ),
    "利用者テスト"
  );
  assert.equal(
    parseKeychainAccountOutput(
      `"acct"<blob>=0x${Buffer.from("probe\\back", "utf8").toString("hex")}\n`
    ),
    "probe\\back"
  );
  assert.equal(parseKeychainAccountOutput('"svce"<blob>="university-fetch:webclass"\n'), null);
  assert.equal(parseKeychainAccountOutput('"acct"<blob>=0x123\n'), null);
  assert.equal(parseKeychainAccountOutput('"acct"<blob>=0xZZ\n'), null);
  assert.equal(parseKeychainAccountOutput(""), null);
});

test("loadCredentials, deleteCredentials, and getAuthStatus classify each failure reason without masking unavailable errors", () => {
  const cases = [
    {
      label: "keychain_locked status 36",
      reason: "keychain_locked",
      err: () => makeExecError({
        status: 36,
        stderr: "security: SecKeychainSearchCopyNext: User interaction is not allowed.",
      }),
    },
    {
      label: "keychain_locked -25308",
      reason: "keychain_locked",
      err: () => makeExecError({ status: 1, stderr: "returned -25308" }),
    },
    {
      label: "permission_denied EACCES",
      reason: "permission_denied",
      err: () => makeExecError({ code: "EACCES", stderr: "permission denied" }),
    },
    {
      label: "permission_denied status 128",
      reason: "permission_denied",
      err: () => makeExecError({ status: 128, stderr: "denied" }),
    },
    {
      label: "permission_denied user canceled",
      reason: "permission_denied",
      err: () => makeExecError({ status: 1, stderr: "User canceled (-128)" }),
    },
    {
      label: "permission_denied errSecAuthFailed",
      reason: "permission_denied",
      err: () => makeExecError({ status: 1, stderr: "errSecAuthFailed" }),
    },
    {
      label: "timeout ETIMEDOUT",
      reason: "timeout",
      err: () => makeExecError({ code: "ETIMEDOUT" }),
    },
    {
      label: "timeout signal",
      reason: "timeout",
      err: () => makeExecError({ signal: "SIGKILL", killed: true }),
    },
    {
      label: "binary_not_found",
      reason: "binary_not_found",
      err: () => makeExecError({ code: "ENOENT", message: "spawn ENOENT SYNTHETIC_LEAK" }),
    },
    {
      label: "execution_failed",
      reason: "execution_failed",
      err: () => makeExecError({ status: 1, stderr: "security: generic failure SYNTHETIC_LEAK" }),
    },
  ];

  for (const { label, reason, err } of cases) {
    const unavailable = reason !== "execution_failed";
    const exec = () => {
      throw err();
    };
    const spawn = () => {
      throw err();
    };

    assert.throws(
      () => loadCredentials("moodle", { ...BASE_OPTIONS, spawn }),
      (error) => {
        assert.ok(error instanceof UniversityFetchError, label);
        assert.equal(error.code, unavailable ? "CREDENTIAL_BACKEND_UNAVAILABLE" : "CREDENTIAL_FETCH_FAILED", label);
        assert.notEqual(error.code, "SESSION_REQUIRED", label);
        assert.equal(error.details.source, "moodle", label);
        assert.equal(error.details.backend, "keychain", label);
        assert.equal(error.details.reason, reason, label);
        assert.match(error.message, /auth-set|login --source|unlock-keychain|security/, label);
        assert.equal(serializedError(error).includes("SYNTHETIC_LEAK"), false, label);
        return true;
      }
    );

    assert.throws(
      () => deleteCredentials("webclass", { ...BASE_OPTIONS, spawn }),
      (error) => {
        assert.ok(error instanceof UniversityFetchError, label);
        assert.equal(error.code, unavailable ? "CREDENTIAL_BACKEND_UNAVAILABLE" : "CREDENTIAL_STORE_FAILED", label);
        assert.equal(error.details.reason, reason, label);
        assert.equal(serializedError(error).includes("SYNTHETIC_LEAK"), false, label);
        return true;
      }
    );

    const status = getAuthStatus({ ...BASE_OPTIONS, exec });
    assert.deepEqual(
      status.webclass,
      {
        configured: false,
        username: null,
        backend: "keychain",
        available: false,
        reason,
      },
      label
    );
  }
});

test("not_found returns null/deleted:false and preserves getAuthStatus available contract", () => {
  const notFoundErrors = [
    makeExecError({ status: 44, stderr: "The specified item could not be found in the keychain." }),
    makeExecError({ status: 1, stderr: "security: The specified item could not be found in the keychain." }),
  ];
  for (const errLike of notFoundErrors) {
    const exec = () => {
      throw errLike;
    };
    const spawn = () => {
      throw errLike;
    };
    assert.equal(loadCredentials("webclass", { ...BASE_OPTIONS, spawn }), null);
    assert.deepEqual(deleteCredentials("webclass", { ...BASE_OPTIONS, spawn }), {
      source: "webclass",
      deleted: false,
      backend: "keychain",
    });
    assert.deepEqual(getAuthStatus({ ...BASE_OPTIONS, exec }).webclass, {
      configured: false,
      username: null,
      backend: "keychain",
      available: true,
    });
  }
});

test("loadCredentials and getAuthStatus decode quoted and hex-encoded accounts", () => {
  const cases = [
    {
      username: "alice",
      output: '    "acct"<blob>="alice"\n',
    },
    {
      username: 'probe "q"uote',
      output: '    "acct"<blob>="probe "q"uote"\n',
    },
    {
      username: "利用者テスト",
      output: `    "acct"<blob>=0x${Buffer.from("利用者テスト", "utf8").toString("hex")}  "利用者テスト"\n`,
    },
  ];
  for (const { username, output } of cases) {
    const calls = [];
    const spawn = (bin, args) => {
      calls.push({ bin, args });
      if (args.includes("-g")) {
        return spawnResult({ status: 0, stdout: "", stderr: 'password: "synthetic-password"\n' });
      }
      return spawnResult({ status: 0, stdout: output, stderr: "" });
    };
    const creds = loadCredentials("webclass", { ...BASE_OPTIONS, spawn });
    assert.deepEqual(creds, { username, password: "synthetic-password" });
    assert.deepEqual(calls[0].args, ["find-generic-password", "-s", "university-fetch:webclass"]);
    assert.deepEqual(calls[1].args, [
      "find-generic-password",
      "-s",
      "university-fetch:webclass",
      "-a",
      username,
      "-g",
    ]);
    assert.equal(calls[1].args.includes("-w"), false);
    assert.deepEqual(getAuthStatus({ ...BASE_OPTIONS, exec: () => output }).webclass, {
      configured: true,
      username,
      backend: "keychain",
    });
  }
});

test("deleteCredentials reports deletion success for keychain backend", () => {
  const calls = [];
  let count = 0;
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    count += 1;
    if (count === 1) {
      return spawnResult({ status: 0, stdout: "", stderr: "password has been deleted.\n" });
    }
    return spawnResult({
      status: 44,
      stderr: "The specified item could not be found in the keychain.",
    });
  };
  assert.deepEqual(deleteCredentials("webclass", { ...BASE_OPTIONS, spawn }), {
    source: "webclass",
    deleted: true,
    backend: "keychain",
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ["delete-generic-password", "-s", "university-fetch:webclass"]);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.timeout, 10000);
});

test("security -i interactive line limit is enforced at the exact 4095-byte boundary before any spawn", () => {
  assert.equal(KEYCHAIN_MAX_INTERACTIVE_LINE_BYTES, 4095);
  assert.equal(KEYCHAIN_MAX_PASSWORD_BYTES, 1536);

  const service = "university-fetch:webclass";
  const maxPassword = "a".repeat(KEYCHAIN_MAX_PASSWORD_BYTES);
  const base = buildSecurityAddCommand({ service, username: "u", password: maxPassword });
  const pad = KEYCHAIN_MAX_INTERACTIVE_LINE_BYTES - Buffer.byteLength(base, "utf8");
  const exactUsername = `u${"x".repeat(pad)}`;
  const exactCommand = buildSecurityAddCommand({
    service,
    username: exactUsername,
    password: maxPassword,
  });
  assert.equal(Buffer.byteLength(exactCommand, "utf8"), KEYCHAIN_MAX_INTERACTIVE_LINE_BYTES);

  const overUsername = `u${"x".repeat(pad + 1)}`;
  assert.throws(
    () => buildSecurityAddCommand({ service, username: overUsername, password: maxPassword }),
    (err) => {
      assert.ok(err instanceof UniversityFetchError);
      assert.equal(err.code, "INVALID_ARGUMENT");
      const text = serializedError(err);
      assert.equal(text.includes(maxPassword), false);
      assert.equal(text.includes(Buffer.from(maxPassword, "utf8").toString("hex")), false);
      return true;
    }
  );

  const okCalls = [];
  let okSaved = false;
  const okSpawn = (bin, args, opts) => {
    okCalls.push({ bin, args, opts });
    if (args[0] === "find-generic-password") {
      return okSaved
        ? spawnResult({ status: 0, stdout: `"acct"<blob>="${exactUsername}"\n` })
        : spawnResult({
            status: 44,
            stderr: "The specified item could not be found in the keychain.",
          });
    }
    okSaved = true;
    return spawnResult({ status: 0 });
  };
  assert.deepEqual(
    saveCredentials("webclass", exactUsername, maxPassword, { ...BASE_OPTIONS, spawn: okSpawn }),
    { source: "webclass", username: exactUsername, stored: true, backend: "keychain" }
  );
  const interactiveCalls = okCalls.filter((call) => call.args[0] === "-i");
  assert.equal(interactiveCalls.length, 1);
  assert.equal(
    Buffer.byteLength(interactiveCalls[0].opts.input, "utf8"),
    KEYCHAIN_MAX_INTERACTIVE_LINE_BYTES
  );

  let overCalls = 0;
  const overSpawn = () => {
    overCalls += 1;
    return spawnResult();
  };
  assert.throws(
    () =>
      saveCredentials("webclass", overUsername, maxPassword, {
        ...BASE_OPTIONS,
        spawn: overSpawn,
      }),
    (err) => {
      assert.ok(err instanceof UniversityFetchError);
      assert.equal(err.code, "INVALID_ARGUMENT");
      return true;
    }
  );
  assert.equal(overCalls, 0);

  const longUsername = "u".repeat(4096);
  assert.throws(
    () =>
      saveCredentials("webclass", longUsername, "synthetic-pw", {
        ...BASE_OPTIONS,
        spawn: overSpawn,
      }),
    { code: "INVALID_ARGUMENT" }
  );
  assert.equal(overCalls, 0);
});

test("parseKeychainPasswordOutput handles quoted ASCII, literal hex, UTF-8 hex, backslashes, and malformed output", () => {
  assert.equal(
    parseKeychainPasswordOutput('keychain: "/fake"\npassword: "deadbeef01234567"\n'),
    "deadbeef01234567"
  );
  assert.equal(
    parseKeychainPasswordOutput('password: "a b"c\'d$e#f;g=h"\n'),
    'a b"c\'d$e#f;g=h'
  );
  assert.equal(parseKeychainPasswordOutput('password: "  spaced  "\r\n'), "  spaced  ");
  assert.equal(parseKeychainPasswordOutput('password: ""\n'), "");

  const japanese = "日本語パスワード";
  const japaneseHex = Buffer.from(japanese, "utf8").toString("hex");
  assert.equal(parseKeychainPasswordOutput(`password: 0x${japaneseHex}\n`), japanese);
  assert.equal(
    parseKeychainPasswordOutput(`password: 0x${japaneseHex}  "日本語"\n`),
    japanese
  );

  const backslash = "probe\\back\\slash";
  const backslashHex = Buffer.from(backslash, "utf8").toString("hex");
  assert.equal(
    parseKeychainPasswordOutput(`password: 0x${backslashHex}  "probe\\back"\n`),
    backslash
  );

  assert.equal(parseKeychainPasswordOutput(""), null);
  assert.equal(parseKeychainPasswordOutput(null), null);
  assert.equal(parseKeychainPasswordOutput('keychain: "/fake"\nversion: 512\n'), null);
  assert.equal(parseKeychainPasswordOutput("password: 0x123\n"), null);
  assert.equal(parseKeychainPasswordOutput("password: 0xZZ\n"), null);
  assert.equal(parseKeychainPasswordOutput("password: 0x\n"), null);
  assert.equal(parseKeychainPasswordOutput("password: 0xff\n"), null);
  assert.equal(parseKeychainPasswordOutput('password: "unterminated\n'), null);
});

test("loadCredentials round-trips quoted ASCII, literal hex-looking ASCII, UTF-8, and backslash passwords via -g", () => {
  const japanese = "日本語のパスワード";
  const cases = [
    {
      label: "printable ASCII special chars",
      password: `a b"c'd$e#f;g=h`,
      gStderr: 'password: "a b"c\'d$e#f;g=h"\n',
    },
    {
      label: "literal hex-looking ASCII",
      password: "deadbeef01234567",
      gStderr: 'password: "deadbeef01234567"\n',
    },
    {
      label: "UTF-8 Japanese",
      password: japanese,
      gStderr: `password: 0x${Buffer.from(japanese, "utf8").toString("hex")}  "日本語"\n`,
    },
    {
      label: "backslash",
      password: "probe\\back\\slash",
      gStderr: `password: 0x${Buffer.from("probe\\back\\slash", "utf8").toString("hex")}\n`,
    },
  ];
  for (const { label, password, gStderr } of cases) {
    const calls = [];
    const spawn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      if (args.includes("-g")) {
        return spawnResult({ status: 0, stdout: "", stderr: gStderr });
      }
      return spawnResult({ status: 0, stdout: '"acct"<blob>="student-01"\n', stderr: "" });
    };
    assert.deepEqual(
      loadCredentials("webclass", { ...BASE_OPTIONS, spawn }),
      { username: "student-01", password },
      label
    );
    assert.deepEqual(calls[0].args, ["find-generic-password", "-s", "university-fetch:webclass"]);
    assert.deepEqual(calls[1].args, [
      "find-generic-password",
      "-s",
      "university-fetch:webclass",
      "-a",
      "student-01",
      "-g",
    ]);
    assert.equal(calls[1].args.includes("-w"), false);
    assert.equal(calls[0].opts.timeout, 10000);
    assert.equal(calls[1].opts.timeout, 10000);
    for (const call of calls) {
      assert.equal(call.args.join(" ").includes(password), false, label);
    }
  }
});

test("loadCredentials rejects missing or malformed -g password output without echoing stderr", () => {
  const canary = "SYNTHETIC_STDERR_CANARY_VALUE";
  for (const gStderr of [
    `keychain: "/fake"\n${canary}\n`,
    `password: 0x123 ${canary}\n`,
    `password: 0xZZ ${canary}\n`,
    `password: ${canary}\n`,
    'password: "unterminated\n',
    "password: 0xff\n",
  ]) {
    const spawn = (_bin, args) => {
      if (args.includes("-g")) {
        return spawnResult({ status: 0, stdout: "", stderr: gStderr });
      }
      return spawnResult({ status: 0, stdout: '"acct"<blob>="student-01"\n', stderr: "" });
    };
    assert.throws(
      () => loadCredentials("webclass", { ...BASE_OPTIONS, spawn }),
      (err) => {
        assert.ok(err instanceof UniversityFetchError);
        assert.equal(err.code, "CREDENTIAL_FETCH_FAILED");
        assert.equal(serializedError(err).includes(canary), false);
        return true;
      }
    );
  }

  for (const gStderr of [
    'password: "pw\ttab"\n',
    `password: 0x${Buffer.from("pw\ttab", "utf8").toString("hex")}\n`,
  ]) {
    const spawn = (_bin, args) => {
      if (args.includes("-g")) {
        return spawnResult({ status: 0, stdout: "", stderr: gStderr });
      }
      return spawnResult({ status: 0, stdout: '"acct"<blob>="student-01"\n', stderr: "" });
    };
    assert.throws(
      () => loadCredentials("webclass", { ...BASE_OPTIONS, spawn }),
      { code: "CREDENTIAL_FETCH_FAILED" }
    );
  }
});

test("classifyKeychainError prioritizes process/status errors over argv-echoed -25300 and honors status 51", () => {
  const argvEchoError = makeExecError({
    status: 36,
    message:
      "Command failed: /usr/bin/security find-generic-password -s university-fetch:webclass -a user-25300 -g",
    stderr: "",
  });
  assert.deepEqual(classifyKeychainError(argvEchoError), {
    unavailable: true,
    reason: "keychain_locked",
  });
  assert.deepEqual(classifyKeychainError(makeExecError({ status: 51 })), {
    unavailable: true,
    reason: "permission_denied",
  });
  assert.deepEqual(
    classifyKeychainError(
      makeExecError({
        status: 51,
        stderr: "The user name or passphrase you entered is not correct.",
      })
    ),
    { unavailable: true, reason: "permission_denied" }
  );
  assert.deepEqual(
    classifyKeychainError(
      makeExecError({
        status: 1,
        message: "Command failed: /usr/bin/security find-generic-password -s x -a user-25300 -g",
        stderr: "",
      })
    ),
    { unavailable: true, reason: "execution_failed" }
  );
  assert.deepEqual(
    classifyKeychainError(
      makeExecError({
        status: 1,
        message: "The specified item could not be found in the keychain.",
        stderr: "",
      })
    ),
    { unavailable: false, reason: "not_found" }
  );
  assert.deepEqual(
    classifyKeychainError(
      makeExecError({
        status: 1,
        message: "The specified item could not be found in the keychain.",
        stderr: "security: generic failure",
      })
    ),
    { unavailable: true, reason: "execution_failed" }
  );

  const status = getAuthStatus({
    ...BASE_OPTIONS,
    exec: () => {
      throw argvEchoError;
    },
  });
  assert.equal(status.webclass.available, false);
  assert.equal(status.webclass.reason, "keychain_locked");

  const spawn = () =>
    spawnResult({
      status: 51,
      stderr: "The user name or passphrase you entered is not correct.",
    });
  assert.throws(
    () => loadCredentials("webclass", { ...BASE_OPTIONS, spawn }),
    (err) =>
      err.code === "CREDENTIAL_BACKEND_UNAVAILABLE" &&
      err.details.reason === "permission_denied"
  );
});

test("saveCredentials removes multiple pre-existing stale accounts and verifies the new effective account", () => {
  const accountOrder = ["old-1", "old-2"];
  const calls = [];
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (args[0] === "find-generic-password") {
      if (accountOrder.length === 0) {
        return spawnResult({ status: 0, stdout: '"acct"<blob>="new-user"\n' });
      }
      return spawnResult({
        status: 0,
        stdout: `"acct"<blob>="${accountOrder[accountOrder.length - 1]}"\n`,
      });
    }
    if (args[0] === "-i") {
      return spawnResult({ status: 0 });
    }
    if (args[0] === "delete-generic-password") {
      const account = args[args.length - 1];
      assert.notEqual(account, "new-user");
      const idx = accountOrder.indexOf(account);
      assert.notEqual(idx, -1);
      accountOrder.splice(idx, 1);
      return spawnResult({ status: 0, stdout: "", stderr: "password has been deleted.\n" });
    }
    return spawnResult({ status: 1, stderr: "unexpected command" });
  };

  const saved = saveCredentials("webclass", "new-user", "synthetic-pw", {
    ...BASE_OPTIONS,
    spawn,
  });
  assert.deepEqual(saved, {
    source: "webclass",
    username: "new-user",
    stored: true,
    backend: "keychain",
  });
  assert.deepEqual(accountOrder, []);
  const deleteCalls = calls.filter((call) => call.args[0] === "delete-generic-password");
  assert.equal(deleteCalls.length, 2);
  assert.deepEqual(
    deleteCalls.map((call) => call.args[4]),
    ["old-2", "old-1"]
  );
  for (const call of deleteCalls) {
    assert.notEqual(call.args[4], "new-user");
  }
  assert.equal(calls.length, 6);
  assert.equal(calls[calls.length - 1].args[0], "find-generic-password");
});

test("saveCredentials never deletes the new account and reports duplicate entries when cleanup cannot converge", () => {
  const calls = [];
  let deleteCount = 0;
  const spawn = (bin, args) => {
    calls.push({ bin, args });
    if (args[0] === "find-generic-password") {
      if (deleteCount === 0) {
        return spawnResult({ status: 0, stdout: '"acct"<blob>="old-user"\n' });
      }
      return spawnResult({ status: 0, stdout: '"acct"<blob>="stubborn-old"\n' });
    }
    if (args[0] === "-i") return spawnResult({ status: 0 });
    if (args[0] === "delete-generic-password") {
      deleteCount += 1;
      return spawnResult({ status: 0, stdout: "", stderr: "password has been deleted.\n" });
    }
    return spawnResult({ status: 1, stderr: "unexpected" });
  };
  assert.throws(
    () =>
      saveCredentials("webclass", "new-user", "synthetic-pw", {
        ...BASE_OPTIONS,
        spawn,
      }),
    (err) => {
      assert.equal(err.code, "CREDENTIAL_STORE_FAILED");
      assert.equal(err.details.reason, "duplicate_entries");
      assert.match(err.message, /duplicate/i);
      return true;
    }
  );
  assert.equal(
    calls.some(
      (call) => call.args[0] === "delete-generic-password" && call.args[4] === "new-user"
    ),
    false
  );
  assert.equal(deleteCount, 2);
});

test("deleteCredentials removes duplicate keychain entries in a loop until not_found", () => {
  const calls = [];
  let remaining = 2;
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (remaining > 0) {
      remaining -= 1;
      return spawnResult({ status: 0, stdout: "", stderr: "password has been deleted.\n" });
    }
    return spawnResult({
      status: 44,
      stderr: "The specified item could not be found in the keychain.",
    });
  };
  assert.deepEqual(deleteCredentials("webclass", { ...BASE_OPTIONS, spawn }), {
    source: "webclass",
    deleted: true,
    backend: "keychain",
  });
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.bin, "/usr/bin/security");
    assert.deepEqual(call.args, ["delete-generic-password", "-s", "university-fetch:webclass"]);
    assert.equal(call.opts.shell, false);
    assert.equal(call.opts.timeout, 10000);
  }

  const notFound = deleteCredentials("webclass", {
    ...BASE_OPTIONS,
    spawn: () =>
      spawnResult({
        status: 44,
        stderr: "The specified item could not be found in the keychain.",
      }),
  });
  assert.deepEqual(notFound, { source: "webclass", deleted: false, backend: "keychain" });
});

test("macOS keychain subprocesses honor custom timeoutMs across save, load, delete, and auth status", () => {
  const saveCalls = [];
  let saveDone = false;
  const saveSpawn = (bin, args, opts) => {
    saveCalls.push({ bin, args, opts });
    if (args[0] === "find-generic-password") {
      return saveDone
        ? spawnResult({ status: 0, stdout: '"acct"<blob>="student-01"\n' })
        : spawnResult({
            status: 44,
            stderr: "The specified item could not be found in the keychain.",
          });
    }
    saveDone = true;
    return spawnResult({ status: 0 });
  };
  saveCredentials("webclass", "student-01", "synthetic-pw", {
    ...BASE_OPTIONS,
    spawn: saveSpawn,
    timeoutMs: 1234,
  });
  assert.ok(saveCalls.length > 0);
  for (const call of saveCalls) assert.equal(call.opts.timeout, 1234);

  const loadCalls = [];
  const loadSpawn = (bin, args, opts) => {
    loadCalls.push({ bin, args, opts });
    if (args.includes("-g")) {
      return spawnResult({ status: 0, stdout: "", stderr: 'password: "synthetic-pw"\n' });
    }
    return spawnResult({ status: 0, stdout: '"acct"<blob>="student-01"\n', stderr: "" });
  };
  loadCredentials("webclass", { ...BASE_OPTIONS, spawn: loadSpawn, timeoutMs: 2345 });
  assert.equal(loadCalls.length, 2);
  for (const call of loadCalls) assert.equal(call.opts.timeout, 2345);

  const deleteCalls = [];
  let deleteRemaining = 1;
  const deleteSpawn = (bin, args, opts) => {
    deleteCalls.push({ bin, args, opts });
    if (deleteRemaining > 0) {
      deleteRemaining -= 1;
      return spawnResult({ status: 0, stdout: "", stderr: "password has been deleted.\n" });
    }
    return spawnResult({
      status: 44,
      stderr: "The specified item could not be found in the keychain.",
    });
  };
  deleteCredentials("webclass", { ...BASE_OPTIONS, spawn: deleteSpawn, timeoutMs: 3456 });
  assert.equal(deleteCalls.length, 2);
  for (const call of deleteCalls) assert.equal(call.opts.timeout, 3456);

  const authCalls = [];
  const authExec = (bin, args, opts) => {
    authCalls.push({ bin, args, opts });
    return '"acct"<blob>="student-01"\n';
  };
  getAuthStatus({ ...BASE_OPTIONS, exec: authExec, timeoutMs: 4567 });
  assert.ok(authCalls.length > 0);
  for (const call of authCalls) assert.equal(call.opts.timeout, 4567);
});

test("hex UTF-8 decoding preserves a leading U+FEFF BOM in passwords and accounts", () => {
  const bomPassword = "\uFEFFsynthetic-pw";
  const bomPasswordHex = Buffer.from(bomPassword, "utf8").toString("hex");
  const passwordStderr = `password: 0x${bomPasswordHex}  "BOM preview"\n`;
  assert.equal(parseKeychainPasswordOutput(passwordStderr), bomPassword);

  const bomAccount = "\uFEFFstudent-01";
  const bomAccountHex = Buffer.from(bomAccount, "utf8").toString("hex");
  assert.equal(
    parseKeychainAccountOutput(`    "acct"<blob>=0x${bomAccountHex}  "BOM preview"\n`),
    bomAccount
  );

  const spawn = (_bin, args) => {
    if (args.includes("-g")) {
      return spawnResult({ status: 0, stdout: "", stderr: passwordStderr });
    }
    return spawnResult({
      status: 0,
      stdout: `"acct"<blob>="student-01"\n`,
      stderr: "",
    });
  };
  assert.deepEqual(loadCredentials("webclass", { ...BASE_OPTIONS, spawn }), {
    username: "student-01",
    password: bomPassword,
  });
});

test("parseKeychainPasswordOutput accepts only bare or quoted hex preview suffixes", () => {
  const password = "日本語パスワード";
  const hex = Buffer.from(password, "utf8").toString("hex");
  assert.equal(parseKeychainPasswordOutput(`password: 0x${hex}\n`), password);
  assert.equal(parseKeychainPasswordOutput(`password: 0x${hex}  "日本語"\n`), password);
  assert.equal(parseKeychainPasswordOutput(`password: 0x${hex}  "a "quoted" preview"\n`), password);

  assert.equal(parseKeychainPasswordOutput(`password: 0x${hex} unquoted-garbage\n`), null);
  assert.equal(parseKeychainPasswordOutput(`password: 0x${hex}  "unterminated\n`), null);

  for (const gStderr of [
    `password: 0x${hex} unquoted-garbage\n`,
    `password: 0x${hex}  "unterminated\n`,
  ]) {
    const spawn = (_bin, args) => {
      if (args.includes("-g")) {
        return spawnResult({ status: 0, stdout: "", stderr: gStderr });
      }
      return spawnResult({ status: 0, stdout: '"acct"<blob>="student-01"\n', stderr: "" });
    };
    assert.throws(
      () => loadCredentials("webclass", { ...BASE_OPTIONS, spawn }),
      { code: "CREDENTIAL_FETCH_FAILED" }
    );
  }
});

test("deleteCredentials allows exactly 50 entries, rejects 51, and propagates final lookup errors", () => {
  const argsFor = (calls) => calls.map((call) => call.args);

  // Exactly 50 entries: 50 successful deletes followed by a not_found metadata lookup.
  const exactCalls = [];
  const exactSpawn = (bin, args, opts) => {
    exactCalls.push({ bin, args, opts });
    if (args[0] === "delete-generic-password") {
      return spawnResult({ status: 0, stdout: "", stderr: "password has been deleted.\n" });
    }
    return spawnResult({
      status: 44,
      stderr: "The specified item could not be found in the keychain.",
    });
  };
  assert.deepEqual(deleteCredentials("webclass", { ...BASE_OPTIONS, spawn: exactSpawn }), {
    source: "webclass",
    deleted: true,
    backend: "keychain",
  });
  assert.equal(exactCalls.length, 51);
  assert.deepEqual(argsFor(exactCalls.slice(0, 50)), Array.from({ length: 50 }, () => [
    "delete-generic-password",
    "-s",
    "university-fetch:webclass",
  ]));
  assert.deepEqual(exactCalls[50].args, ["find-generic-password", "-s", "university-fetch:webclass"]);

  // 51 entries: 50 successful deletes followed by a lookup that still finds an entry.
  const overCalls = [];
  const overSpawn = (bin, args, opts) => {
    overCalls.push({ bin, args, opts });
    if (args[0] === "delete-generic-password") {
      return spawnResult({ status: 0, stdout: "", stderr: "password has been deleted.\n" });
    }
    return spawnResult({ status: 0, stdout: '"acct"<blob>="student-01"\n', stderr: "" });
  };
  assert.throws(
    () => deleteCredentials("webclass", { ...BASE_OPTIONS, spawn: overSpawn }),
    (err) =>
      err instanceof UniversityFetchError &&
      err.code === "CREDENTIAL_STORE_FAILED" &&
      err.details.reason === "delete_limit_exceeded"
  );
  assert.equal(overCalls.length, 51);
  assert.deepEqual(overCalls[50].args, ["find-generic-password", "-s", "university-fetch:webclass"]);

  // A metadata lookup failure with another reason propagates the classified error.
  const errorSpawn = (_bin, args) => {
    if (args[0] === "delete-generic-password") {
      return spawnResult({ status: 0, stdout: "", stderr: "password has been deleted.\n" });
    }
    return spawnResult({
      status: 36,
      stderr: "security: SecKeychainSearchCopyNext: User interaction is not allowed.",
    });
  };
  assert.throws(
    () => deleteCredentials("webclass", { ...BASE_OPTIONS, spawn: errorSpawn }),
    (err) =>
      err instanceof UniversityFetchError &&
      err.code === "CREDENTIAL_BACKEND_UNAVAILABLE" &&
      err.details.reason === "keychain_locked"
  );
});

test("classifyKeychainError ignores bare numeric codes in message fallback when stderr is empty", () => {
  for (const code of ["-25308", "-128", "-25293"]) {
    assert.deepEqual(
      classifyKeychainError(
        makeExecError({
          status: 1,
          message: `Command failed: /usr/bin/security find-generic-password -s x -a user${code} -g`,
          stderr: "",
        })
      ),
      { unavailable: true, reason: "execution_failed" },
      code
    );
  }
  assert.deepEqual(
    classifyKeychainError(
      makeExecError({ status: 1, message: "User interaction is not allowed", stderr: "" })
    ),
    { unavailable: true, reason: "keychain_locked" }
  );
  assert.deepEqual(
    classifyKeychainError(makeExecError({ status: 1, message: "User canceled", stderr: "" })),
    { unavailable: true, reason: "permission_denied" }
  );
});
