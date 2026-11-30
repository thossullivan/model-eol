<!-- Trimmed live capture (Accept: text/markdown) of https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirement-schedule, 2026-11-30: the Azure OpenAI table cut to five rows, with every note after it. -->

# Model retirement schedule - Microsoft Foundry | Microsoft Learn

This article lists the retirement schedule for Foundry Models, including the current lifecycle stage, retirement date, and suggested replacement. Use it to plan migrations before a model is deprecated or retired. For details on what each lifecycle stage means and how notifications work, see [Microsoft Foundry Models lifecycle and support policy](model-retirements).

The **Replacement** column identifies Microsoft's recommended replacement and, where supported, the target for automatic upgrades at retirement. You don't need to wait for a replacement to be listed before evaluating or manually migrating to another compatible model. Evaluate available models using your application and data, comparing quality, latency, and cost. For selection criteria and the full migration process, see [Model migration process](../../foundry-models/concepts/model-migration).

## Foundry Models sold by Azure

This section lists the retirement lifecycle for Foundry Models sold by Azure.

### Azure OpenAI

| Model | Version | Lifecycle | Retirement date | Replacement |
| --- | --- | --- | --- | --- |
| codex-mini | 2025-05-16 | Deprecated | 2026-11-17 | — |
| gpt-4o | 2024-05-13 | Deprecated | 2027-01-14^2^ | gpt-5.1 (2025-11-13) |
| gpt-4o | 2024-08-06 | Deprecated | 2027-04-14^3^ | gpt-5.1 |
| o1 | 2024-12-17 | Deprecated | 2026-11-19 | gpt-5.6-sol^4^ |
| o3-mini | 2025-01-31 | Deprecated | 2026-11-19 | gpt-5.6-terra^4^ |

^2^ All active customer-facing base-model inference offers for gpt-4o version 2024-05-13 in Azure public cloud retire on January 14, 2027, in all applicable regions. These offers include Global Standard, Data Zone Standard, Regional Provisioned, Global Provisioned, Data Zone Provisioned, and Global Batch. Regional Standard deployments retired on March 31, 2026; that date is unchanged.

Global Standard and Data Zone Standard deployments of gpt-4o version 2024-05-13 automatically upgrade to gpt-5.1 version 2025-11-13 at retirement. Provisioned deployments aren't automatically upgraded; create replacement deployments and move your traffic before retirement.

^3^ April 14, 2027 applies to all active customer-facing base-model inference offers in all applicable regions in Azure public cloud for gpt-4o versions 2024-08-06 and 2024-11-20, gpt-4o-mini version 2024-07-18, and gpt-4.1-mini version 2025-04-14. Already-retired Regional Standard deployments remain retired. For fine-tuning training and deployment retirement dates, see the separate schedules below.

^4^ The listed replacement applies where gpt-5.6-sol or gpt-5.6-terra is available for your deployment type and region. These models aren't offered for Batch or Regional Standard deployments, and gpt-5.6-sol has limited Global Provisioned coverage. If the listed replacement isn't available, consider these starting points. They aren't tested equivalents, so evaluate them with your workload before you migrate:

- **Global Batch and US Data Zone Batch**: gpt-5.4 (2026-03-05) or gpt-5.4-mini (2026-03-17).
- **EU Data Zone Batch**: gpt-4.1 or gpt-4.1-mini (2025-04-14).
- **Regional Standard**: gpt-5.1 (2025-11-13), where available.
- **Global Provisioned and Regional Provisioned**: Check availability for your region.

For current availability, see [Standard](../../foundry-models/concepts/models-sold-directly-by-azure-region-availability?pivots=standard), [Provisioned](../../foundry-models/concepts/models-sold-directly-by-azure-region-availability?pivots=provisioned), and [Batch](../../foundry-models/concepts/models-sold-directly-by-azure-region-availability?pivots=batch) region availability.
