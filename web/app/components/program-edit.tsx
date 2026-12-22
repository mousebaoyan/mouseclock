import { Form, Link, useNavigation } from "react-router";
import { placesOf } from "../../server/modules/programs/fields.ts";
import { DatesInputs, FieldInputs, placesNow, type Program } from "./field-input.tsx";
import { Field, FormMessage } from "./form.tsx";
import { Button, buttonVariants } from "./ui/button.tsx";

// Opens the form of a field, or with "program" of its name, cohort and kind, in place: the address says which, so a reload keeps it open.
export function EditLink({ group }: { group: string }) {
  return (
    <Link
      to={`?edit=${group}`}
      replace
      preventScrollReset
      className={buttonVariants({ variant: "ghost", size: "xs", className: "-my-1" })}
    >
      修改
    </Link>
  );
}

export function EditForm({
  group,
  program,
  error,
}: {
  group: string;
  program: Program;
  error?: string;
}) {
  const busy = useNavigation().state !== "idle";
  return (
    <Form method="post" preventScrollReset className="card space-y-4 p-4 sm:p-5">
      <input type="hidden" name="intent" value="edit" />
      <input type="hidden" name="group" value={group} />
      {group === "dates" ? (
        <DatesInputs now={placesNow(program)} />
      ) : (
        <FieldInputs fields={placesOf(group)} now={placesNow(program)} />
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="修改理由">
          <input
            name="reason"
            required
            maxLength={500}
            placeholder="例如：补充通知调整了截止时间"
            className="field"
          />
        </Field>
        <Field label="修改依据" hint="原文或截图的链接，或者写明在哪看到的">
          <input name="basis" required maxLength={2000} className="field" />
        </Field>
      </div>
      <FormMessage error={error} />
      <div className="flex gap-2">
        <Button size="sm" disabled={busy}>
          {busy ? "正在保存…" : "保存"}
        </Button>
        <Link
          to="."
          replace
          preventScrollReset
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          取消
        </Link>
      </div>
    </Form>
  );
}
