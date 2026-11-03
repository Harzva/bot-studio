# Mac Computer 0.3.0 integration

The plugin combines ComputerUse native text (typeText / pressKey with semanticText) and the host-only AppUse AXValue setter (setSemanticText). Both remain separate authority paths. Structured AppUse observations revoke older ComputerUse text grants; ordinary ComputerUse observations never grant structured AppUse capture authority. Denial and unknown outcomes do not choose another input method or automatically retry.

The plugin candidate includes its rebuilt arm64 helper and source/provenance. The archive prepared for this integration is unsigned transport; production publisher signing, catalog admission and native application acceptance remain separate release steps.

General Mac observation and explicit per-action ComputerUse do not require the AppUse structured-evidence allowlist. The reviewed-helper list and production WeChat compatibility remain unexpanded by this integration: WeChat currently supports passive visible OCR with unknown account/conversation identity, and has no production semantic send profile. Production prepare/commit and conversation-aware watch remain unavailable until a concrete version/layout and its identity, composition, draft and own-bubble evidence are accepted.

Offline evidence for this integration: 994 Node checks passed, 9 skips retained; 70 pure Swift fixtures passed. The compiled helper accepted a real continuous-clock RPC, rejected unknown fields for both text protocols before execution, and exited after sole-client EOF. These checks do not establish physical desktop input, real WeChat messaging, hardware, or packaged UI acceptance.
