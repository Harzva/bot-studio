# Dispatching a native Mac action from the main Bot

A paired Apple Silicon Mac can accept an explicitly configured native action. The receiving Bot must be assigned to that workstation and have Tools and Desktop enabled there. Its node process must run under a macOS account in an active desktop session with the required Accessibility grant. This path uses Accessibility only, so it does not require Screen Recording.

Start the workstation's OpenBot Node with `--with-cua --cua-config /absolute/private/cua.json`. Configure the pinned official CUA Driver 0.38.0 binary and SDK dependencies from the corresponding OpenBot source distribution. The file must belong to the current user with mode 0600. Example (illustrative values):

```json
{
  "version": 1,
  "botId": "mac_worker",
  "runtimeRoot": "/absolute/owned/vendor/cua-driver",
  "operations": [
    {
      "pid": 1200,
      "windowId": 2300,
      "application": "Fixture",
      "window": "Native test window",
      "button": "Apply",
      "expectedText": "Applied"
    }
  ]
}
```

Set the PID and native window ID for the exact authorized running application. A restarted process requires a fresh local grant and node start. The main Bot sends a `tasks_dispatch` request with `mode: "cua"`, the explicitly bound `hostId`, and `cuaAction` containing `application`, `window`, `button`, and `expectedText`. The host approves dispatch and the actual observations and click individually. The supported result is one click on an exact accessible button and new, independently observed text in that same window. The original conversation receives a receipt after verification. If an action might have happened but cannot be confirmed, inspect the workstation before issuing a separate request. Unconfirmed runs do not replay on restart.
