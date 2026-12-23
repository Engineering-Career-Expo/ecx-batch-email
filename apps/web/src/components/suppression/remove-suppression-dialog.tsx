import { Loader2 } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useRemoveSuppression } from "@/hooks/use-suppression";
import { getErrorMessage } from "@/lib/api";
import type { SuppressionItem } from "@/types/api";

export function RemoveSuppressionDialog({ item, onClose }: { item?: SuppressionItem; onClose: () => void }) {
  const remove = useRemoveSuppression();

  function onOpenChange(next: boolean) {
    if (next || remove.isPending) return;
    remove.reset();
    onClose();
  }

  return (
    <Dialog open={item !== undefined} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md rounded-3xl">
        <DialogHeader>
          <DialogTitle>Remove from the list?</DialogTitle>
          <DialogDescription>
            <span className="break-all font-medium text-slate-700">{item?.email}</span> can get campaign emails again from the
            next upload. Campaigns already sent stay as they are.
          </DialogDescription>
        </DialogHeader>
        {remove.isError && <ErrorNote message={getErrorMessage(remove.error)} />}
        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" className="h-11 rounded-xl" disabled={remove.isPending} onClick={() => onOpenChange(false)}>
            Keep it
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="h-11 rounded-xl"
            disabled={remove.isPending || !item}
            onClick={() =>
              item &&
              remove.mutate(item.id, {
                onSuccess: () => {
                  remove.reset();
                  onClose();
                },
              })
            }
          >
            {remove.isPending && <Loader2 className="animate-spin" />}
            Remove
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
