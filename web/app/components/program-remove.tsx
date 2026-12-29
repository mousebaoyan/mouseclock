import { useEffect, useEffectEvent, type ReactNode } from "react";
import { Form, useNavigation } from "react-router";
import type { loader } from "../routes/program-merge-targets.ts";
import { usePart } from "../unreached.ts";
import { Field, FormMessage } from "./form.tsx";
import type { Decide } from "./review-decision.tsx";
import { PROGRAM_KINDS } from "./tags.tsx";
import { Button } from "./ui/button.tsx";
import { Select } from "./ui/select.tsx";

// What an admin does about a program that shouldn't stand on its own (design §12.2), on its page or
// on the review page, whose cards send forms their own way with `onSubmit`.

type Props = { cancel: ReactNode; error?: string; onSubmit?: Decide };

type Target = { name: string; college: string; cohort: number; kind: keyof typeof PROGRAM_KINDS };

export function targetLabel({ name, college, cohort, kind }: Target) {
  return `${college}　${cohort} 届　${PROGRAM_KINDS[kind].label}　${name}`;
}

export function MergeForm({ programId, cancel, error, onSubmit }: Props & { programId: number }) {
  const busy = useNavigation().state !== "idle";
  const { load, data, failed } = usePart<typeof loader>();
  const path = `/programs/${programId}/merge-targets`;
  const onShown = useEffectEvent(load);
  useEffect(() => {
    onShown(path);
  }, [path]);
  return (
    <Form method="post" preventScrollReset onSubmit={onSubmit} className="space-y-3">
      <input type="hidden" name="intent" value="merge" />
      <input type="hidden" name="program" value={programId} />
      <p className="text-[13px] text-muted-foreground">
        各版通知、修改、订阅和反馈将移到所选项目，名称、届别和类型以所选项目为准，所选项目暂无报名通知时使用当前项目的名称。合并后不能撤销
      </p>
      <div className="space-y-1.5">
        <span className="block text-[13px] font-medium">合并到</span>
        <Select
          key={data ? "loaded" : "loading"}
          name="into"
          aria-label="合并到"
          required
          options={[
            { value: "", label: data ? "请选择项目" : failed ? "无法加载" : "正在加载…" },
            ...(data?.programs ?? []).map((program) => ({
              value: String(program.id),
              label: targetLabel(program),
            })),
          ]}
        />
      </div>
      <FormMessage error={error} />
      <div className="flex gap-2">
        {failed && !data && (
          <Button type="button" size="sm" variant="outline" onClick={() => load(path)}>
            重新加载
          </Button>
        )}
        <Button size="sm" disabled={busy || !data}>
          合并
        </Button>
        {cancel}
      </div>
    </Form>
  );
}

// Such as one made from a notice that isn't about admissions.
export function DeleteForm({ programId, cancel, error, onSubmit }: Props & { programId: number }) {
  const busy = useNavigation().state !== "idle";
  return (
    <Form method="post" preventScrollReset onSubmit={onSubmit} className="space-y-3">
      <input type="hidden" name="intent" value="delete" />
      <input type="hidden" name="program" value={programId} />
      <p className="text-[13px] text-muted-foreground">
        删除后项目不再显示，待审核条目一并关闭；版本、快照和修改记录保留
      </p>
      <Field label="删除理由">
        <input
          name="reason"
          required
          maxLength={500}
          placeholder="例如：不属于招生通知"
          className="field"
        />
      </Field>
      <FormMessage error={error} />
      <div className="flex gap-2">
        <Button size="sm" variant="destructive" disabled={busy}>
          删除项目
        </Button>
        {cancel}
      </div>
    </Form>
  );
}
