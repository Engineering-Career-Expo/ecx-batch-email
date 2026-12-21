import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAddSuppression } from "@/hooks/use-suppression";
import { getErrorMessage } from "@/lib/api";
import type { AddSuppressionResult } from "@/types/api";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NOTE_LIMIT = 500;

interface AddSuppressionDialogProps {
  open: boolean;
  onClose: () => void;
  onAdded: (result: AddSuppressionResult) => void;
}

export function AddSuppressionDialog({ open, onClose, onAdded }: AddSuppressionDialogProps) {
  const add = useAddSuppression();
  const [email, setEmail] = useState("");
  const [note, setNote] = useState("");
  const [emailError, setEmailError] = useState<string>();

  function onOpenChange(next: boolean) {
    if (next || add.isPending) return;
    setEmail("");
    setNote("");
    setEmailError(undefined);
    add.reset();
    onClose();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = email.trim();
    if (!EMAIL_PATTERN.test(trimmed)) {
      setEmailError("Enter a valid email address.");
      return;
    }
    setEmailError(undefined);
    add.mutate(
      { email: trimmed, note: note.trim() || undefined },
      {
        onSuccess: (result) => {
          setEmail("");
          setNote("");
          add.reset();
          onAdded(result);
          onClose();
        },
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md rounded-3xl">
        <form onSubmit={submit} noValidate className="space-y-5">
          <DialogHeader>
            <DialogTitle>Add to the suppression list</DialogTitle>
            <DialogDescription>They won't get any campaign email from ECX until an admin removes them.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="suppress-email">Email address</Label>
            <Input
              id="suppress-email"
              type="email"
              autoComplete="off"
              autoFocus
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              aria-invalid={emailError ? true : undefined}
              aria-describedby={emailError ? "suppress-email-error" : undefined}
              placeholder="name@example.com"
              className="h-11 rounded-xl border-slate-200 px-3.5"
            />
            {emailError && (
              <p id="suppress-email-error" className="text-sm text-ecx-red">
                {emailError}
              </p>
            )}
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label htmlFor="suppress-note">Note</Label>
              <span className="text-xs text-slate-400">Optional</span>
            </div>
            <textarea
              id="suppress-note"
              rows={3}
              maxLength={NOTE_LIMIT}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Why are they being added?"
              className="flex w-full resize-none rounded-xl border border-slate-200 bg-transparent px-3.5 py-2.5 text-base shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:text-sm"
            />
          </div>
          {add.isError && <ErrorNote message={getErrorMessage(add.error)} />}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" className="h-11 rounded-xl" disabled={add.isPending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" className="h-11 rounded-xl" disabled={add.isPending}>
              {add.isPending && <Loader2 className="animate-spin" />}
              Add to list
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
