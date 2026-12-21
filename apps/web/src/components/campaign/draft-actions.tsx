import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { Loader2, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useDeleteCampaign, useRenameCampaign } from "@/hooks/use-campaigns";
import { getErrorMessage } from "@/lib/api";
import type { Campaign } from "@/types/api";

export function DraftActions({ campaign }: { campaign: Campaign }) {
  const [dialog, setDialog] = useState<"rename" | "delete">();
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon" aria-label="Draft options" className="h-11 w-11 shrink-0 rounded-xl bg-white">
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48 rounded-2xl p-1.5">
          <DropdownMenuItem onSelect={() => setDialog("rename")} className="gap-2.5 rounded-xl px-3 py-2.5">
            <Pencil />
            Rename
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setDialog("delete")} className="gap-2.5 rounded-xl px-3 py-2.5 text-ecx-red focus:bg-red-50 focus:text-ecx-red">
            <Trash2 />
            Delete draft
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <RenameDialog campaign={campaign} open={dialog === "rename"} onClose={() => setDialog(undefined)} />
      <DeleteDialog campaign={campaign} open={dialog === "delete"} onClose={() => setDialog(undefined)} />
    </>
  );
}

function RenameDialog({ campaign, open, onClose }: { campaign: Campaign; open: boolean; onClose: () => void }) {
  const [name, setName] = useState(campaign.name);
  const rename = useRenameCampaign(campaign.id);

  function onOpenChange(next: boolean) {
    if (next) return;
    rename.reset();
    setName(campaign.name);
    onClose();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (name.trim() === "") return;
    rename.mutate(name.trim(), { onSuccess: onClose });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md rounded-3xl">
        <form onSubmit={submit} className="space-y-5">
          <DialogHeader>
            <DialogTitle>Rename campaign</DialogTitle>
            <DialogDescription>Only you and your team see this name.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="rename-campaign">Campaign name</Label>
            <Input
              id="rename-campaign"
              value={name}
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
              className="h-11 rounded-xl border-slate-200 px-3.5"
            />
          </div>
          {rename.isError && <ErrorNote message={getErrorMessage(rename.error)} />}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" className="h-11 rounded-xl" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" className="h-11 rounded-xl" disabled={rename.isPending || name.trim() === ""}>
              {rename.isPending && <Loader2 className="animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({ campaign, open, onClose }: { campaign: Campaign; open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const remove = useDeleteCampaign(campaign.id);

  function onOpenChange(next: boolean) {
    if (next) return;
    remove.reset();
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md rounded-3xl">
        <DialogHeader>
          <DialogTitle>Delete this draft?</DialogTitle>
          <DialogDescription>
            “{campaign.name}” and its recipient list will be removed. This can't be undone.
          </DialogDescription>
        </DialogHeader>
        {remove.isError && <ErrorNote message={getErrorMessage(remove.error)} />}
        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" className="h-11 rounded-xl" onClick={() => onOpenChange(false)}>
            Keep it
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="h-11 rounded-xl"
            disabled={remove.isPending}
            onClick={() => remove.mutate(undefined, { onSuccess: () => navigate("/campaigns", { replace: true }) })}
          >
            {remove.isPending && <Loader2 className="animate-spin" />}
            Delete draft
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
