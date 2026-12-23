# rithmic

An async Rust client for Rithmic's R|Protocol API (protobuf messages over a WebSocket), modeled on
the Python [async_rithmic](https://github.com/rundef/async_rithmic). This first version covers
market data only:

- **Ticker plant**: trades, best bid/offer, the order book by price level, the order book by order
  (depth by order, snapshot and updates), front month contracts (and their rolls), reference data,
  and symbol search.
- **History plant**: time bars (second, minute, daily, weekly) and trades (tick replay), paged past
  Rithmic's 10,000-row cap, plus live time bars.

Each plant runs as a task that owns its connection. The task:

- logs in;
- sends heartbeats;
- matches answers to requests (by `user_msg`);
- passes pushed messages on as `Event`s;
- when the connection drops, logs in again (exponential backoff with jitter) and resends the
  subscriptions.

A forced logout (the same user logged in elsewhere) logs in again once. A second forced logout
within 10 minutes, or a refused login, stops the plant until you call `reconnect()`, so that
retrying doesn't lock the account.

```rust
let cfg = rithmic::Config::new(rithmic::TEST_URL, rithmic::Credentials {
    user: "...".into(), password: "...".into(), system_name: rithmic::TEST_SYSTEM.into(),
    app_name: "MyApp".into(), app_version: "1.0".into(),
});
let client = rithmic::Client::new(cfg);
let (ticker, mut events) = client.ticker().await?;
let es = ticker.front_month("ES", "CME", true).await?;
ticker.subscribe(es.trading_symbol(), "CME", rithmic::bits::LAST_TRADE | rithmic::bits::ORDER_BOOK).await?;
while let Some(e) = events.recv().await { /* Event::LastTrade, Event::OrderBook, Event::Status… */ }
```

## The protos are not in this repository

Rithmic licenses the R|Protocol SDK, including its `.proto` files, and does not allow you to
redistribute them. Get the SDK from Rithmic, then do one of the following:

- Copy its `proto/` files into `crates/rithmic/proto/`. The repository's `.gitignore` excludes
  that folder.
- Set `RITHMIC_PROTO_DIR` to the SDK's `proto/` folder.

`build.rs` lists the protos it compiles (39 of them). It compiles them with `protox` and
`prost-build`, so you do not need `protoc`.

When the protos are missing, the crate still builds: it is empty, `rithmic::AVAILABLE` is false,
and the build prints a warning. FutureCharts then builds without its Rithmic venue. The venue
appears in the app, but it says that this build has no Rithmic support.

## Notes

- **Framing.** Rithmic's own samples send one raw protobuf message per binary WebSocket frame,
  so that is what the client sends (`Framing::Raw`). async_rithmic sends a 4-byte length prefix
  instead (`Framing::LengthPrefixed`). The client reads either kind of frame.
- **Template version.** The client logs in with template version 5.55, the version that the SDK's
  samples use.
- **Login spacing.** A client's plants log in at least 1.5 s apart (`Config::login_gap`).
- **Test environment.** The test system (`TEST_URL`, "Rithmic Test") has no historical data.

## Tests

`cargo test -p rithmic` (from `src-tauri/`) runs the unit tests and the tests in
`tests/fake_server.rs`. These run against a fake Rithmic server on localhost and cover:

- login;
- requests and their answers;
- pushed events;
- resending subscriptions after a dropped connection;
- the forced-logout rule;
- a refused login;
- length-prefixed frames;
- paging tick replay.
