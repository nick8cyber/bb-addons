import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const permissionModeSchema = z.enum(["accept-edits", "auto", "full"]);

const policyValidationErrorCodeSchema = z.enum([
  "invalid_json",
  "invalid_root",
  "unknown_key",
  "invalid_provider_pattern",
  "invalid_project_key",
  "invalid_value",
  "invalid_env_name",
  "forbidden_env_name",
  "invalid_env_value",
  "env_limit_exceeded",
]);

export const policyValidationErrorSchema = z.object({
  code: policyValidationErrorCodeSchema,
  path: z.string(),
  message: z.string(),
});

export const effectiveRuleSourcesSchema = z.object({
  permissionMode: z.string().optional(),
  reasoningLevel: z.string().optional(),
  serviceTier: z.string().optional(),
  model: z.string().optional(),
  env: z.record(z.string(), z.string()),
});

export const resolvedExecutionRuleSchema = z.object({
  enabled: z.boolean(),
  permissionMode: permissionModeSchema.optional(),
  reasoningLevel: z.string().optional(),
  serviceTier: z.string().optional(),
  model: z.string().optional(),
  env: z.record(z.string(), z.string()),
  sources: effectiveRuleSourcesSchema,
});

export const adaptedSelectionSchema = z.object({
  permissionMode: permissionModeSchema.optional(),
  reasoningLevel: z.string().optional(),
  serviceTier: z.string().optional(),
  model: z.string().optional(),
});

export const rpcContract = defineRpcContract({
  getEffectivePreview: {
    input: z
      .object({
        providerId: z.string().min(1),
        projectId: z.string().nullable().optional(),
      })
      .strict(),
    output: z.object({
      enabled: z.boolean(),
      providerId: z.string(),
      projectId: z.string().nullable(),
      providerKnown: z.boolean(),
      resolved: resolvedExecutionRuleSchema,
      adapted: adaptedSelectionSchema,
      sources: effectiveRuleSourcesSchema,
      validationErrors: z.array(policyValidationErrorSchema),
      registeredProviders: z.array(z.string()),
    }),
  },
  updateRules: {
    input: z
      .object({
        rules: z.string(),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
      rules: z.string(),
      errors: z.array(policyValidationErrorSchema),
      registeredProviders: z.array(z.string()),
    }),
  },
  syncProviders: {
    input: z.object({}).strict(),
    output: z.object({
      registeredProviders: z.array(z.string()),
      newlyRegistered: z.array(z.string()),
      total: z.number().int().nonnegative(),
    }),
  },
});

export type ExecutionDefaultsRpcContract = typeof rpcContract;
