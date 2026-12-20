# Experiential Labs for Pi

A community provider extension for using the Experiential Labs gateway in Pi. Choose a model from your account in `/model` and use it with Pi's existing tools and sessions.

## Install

Requires Pi 1.9.0 or later in the 1.x series and Node.js 22.19 or later.

```sh
pi install git:github.com/ronedgecomb/pi-experientiallabs
```

From a checkout, use `pi install .`. Start Pi, or run `/reload` in an open session.

## Connect to Experiential Labs

1. Get an API key from your [Experiential Labs account](https://platform.experientiallabs.ai/settings/api-keys).
2. Run `/login experiential` in Pi and enter the key. You can also set `EXPLABS_API_KEY` or `EXP_API_KEY` before launching Pi.
3. Open `/model`, search for `experiential`, and select a chat model. Pi refreshes the catalog using your credentials.

Use `/thinking` to choose an effort the gateway advertises for that model. Pi labels the gateway's `none` effort `off`. When the hosted model list omits the efforts, the extension looks them up on the model's default route in the platform catalog. It can also reuse levels saved for the same account and gateway. With only a reasoning support flag, Pi uses its default levels. [Experiential platform catalog](https://docs.experientiallabs.ai/reference/list-catalog-models)

With a key configured, you can use `experiential-small`, `experiential-medium`, or `experiential-large` from the first launch. Existing sessions and scripts can still use `experiential-small-model` and `experiential-large-model`.

The extension offers `experiential-small` first when Pi falls back to the available Experiential models. Pi defaults to `medium` thinking. To start with this model even when other providers are available, set `"defaultProvider": "experiential"` and `"defaultModel": "experiential-small"` in [Pi’s settings](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md).

```sh
pi --model experiential/experiential-small -p "Summarize this project."
```

After discovery, `pi --list-models experiential` shows the saved models for use in scripts. The extension checks [your account's model catalog](https://docs.experientiallabs.ai/reference/list-models) for tool support, output limits, and token prices. It uses the [advertised input limit](https://docs.experientiallabs.ai/docs/coding-agents#context-budget-use-max_input_tokens) when available. For a combined context window, it reserves space for output. Missing prices contribute zero to Pi's cost estimate.

## Hosted plans and promotions

Search `/model free`, `/model promo`, `/model 50%` or `/model zdr`. Pi also searches labels in `/scoped-models`. A search is fuzzy, so check the label before selecting a model.

| Label | Meaning |
| --- | --- |
| Free only | A listed `:free` route stops when its promotion runs out. |
| Free on Pro, Max or Ultra | Plan coverage while the applicable allowance lasts. Further use can draw from your wallet. |
| Free core | A shared token allowance on the Free plan. |
| 50% off | The plan discount while the daily allowance lasts. |
| 50% off · Promo or Free promo | An eligible promotion. The larger of a plan discount and a promotion applies. |
| ZDR | The gateway confirms zero data retention on every eligible route. |

While a hosted model is selected, Pi's footer shows your plan, the active benefit, today's remaining credits or tokens and the organization's dollar balance.

```text
Pro · Included · 700/700 daily credits left · $45.34 balance
```

At 10% of the daily allowance or less, the footer shows the time to reset. [Plan discounts](https://docs.experientiallabs.ai/kb/plans-and-pricing) and included models share the daily allowance. [Free usage rules](https://docs.experientiallabs.ai/kb/free-models) explain when requests stop or continue on credits.

### Account overlay

Run `/experiential` in Pi's terminal to open [account details](https://docs.experientiallabs.ai/docs/account-api) over the conversation. Use **Tab** and **Shift+Tab** to move between views.

- **Overview** shows how much of your daily allowance remains, when it resets, your account balance and the current hosted model's rates per million tokens.
- **Benefits** lists eligible models by discount. Press **/** to search by name, ID, benefit or `ZDR`, then **Enter** to apply the filter. Use the arrow keys or Page Up and Page Down to browse. **Enter** on a row shows the model's rates, token limits and available thinking levels.
- **Usage** separates lifetime account credits, plan allowances and spending on the current API key. Reset times use your local time zone.

Browsing leaves your model unchanged. To switch, press **s** in model details or **Ctrl+Enter** on a row if your terminal supports it. The session's model scope still applies.

Press **r** to refresh the account and catalog in place. **Esc** backs out of details, clears a search or closes the overlay. Pi's session total uses catalog rates. Both that total and the overlay's discounted estimate can differ from the final charge.

Account reads use Pi's hosted credential. The extension refreshes balances on session start, model changes and completed runs, grouping reads within 15 seconds. Public plan discounts are cached for five minutes. Live labels and balances stay out of the saved model catalog. Offline sessions and self-hosted gateways skip account reads.

## Self-hosted gateway

Start your Experiential gateway with `exp`. Set `EXP_GATEWAY_KEY` to the key it issued before starting Pi. This adds the `experiential-local` provider at `http://127.0.0.1:8000/v1`.

Set `EXPLABS_BASE_URL` for another gateway address. Setting the URL also enables `/login experiential-local` if you prefer to store the key in Pi. A saved self-hosted login belongs to that URL. When you switch gateways, sign in for the new address or set its `EXP_GATEWAY_KEY`. Open `/model` to discover the aliases it serves.

For aliases that publish only an ID, the extension assumes a 128,000-token combined window and reserves 8,192 tokens for output. You can set the limits for your deployment in Pi's `models.json`. [Pi model configuration](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)

## Development

```sh
npm ci --ignore-scripts
npm run check
npm test
```

The test suite runs Pi against a loopback gateway, including a streaming tool call. It uses synthetic credentials and a temporary Pi profile.

Licensed under [Apache 2.0](LICENSE).
