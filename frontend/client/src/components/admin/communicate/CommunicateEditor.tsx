import { useEffect, useRef, useState } from "react";
import { useEditor, EditorContent, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import UnderlineExt from "@tiptap/extension-underline";
import Link from "@tiptap/extension-link";
import TextAlign from "@tiptap/extension-text-align";
import { TextStyle } from "@tiptap/extension-text-style";
import Color from "@tiptap/extension-color";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Italic,
  List,
  ListOrdered,
  Redo,
  Sparkles,
  Underline,
  Undo,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  COMMUNICATE_VARIABLES,
  reminderStarter,
} from "@shared/communicateVariables";

function ToolbarButton({
  onClick,
  isActive = false,
  disabled = false,
  tooltip,
  icon,
}: {
  onClick: () => void;
  isActive?: boolean;
  disabled?: boolean;
  tooltip: string;
  icon: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={tooltip}
          className={cn("h-8 w-8", isActive && "bg-accent text-accent-foreground")}
          onClick={onClick}
          disabled={disabled}
        >
          {icon}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

function EditorToolbar({ editor, readOnly }: { editor: Editor | null; readOnly: boolean }) {
  if (!editor) return null;
  return (
    <div className="flex flex-wrap items-center gap-1 rounded-t-md border-b bg-muted/30 p-2">
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleBold().run()}
        disabled={readOnly}
        isActive={editor.isActive("bold")}
        tooltip="Negrito (Ctrl+B)"
        icon={<Bold className="h-4 w-4" />}
      />
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleItalic().run()}
        disabled={readOnly}
        isActive={editor.isActive("italic")}
        tooltip="Itálico (Ctrl+I)"
        icon={<Italic className="h-4 w-4" />}
      />
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleUnderline().run()}
        disabled={readOnly}
        isActive={editor.isActive("underline")}
        tooltip="Sublinhado (Ctrl+U)"
        icon={<Underline className="h-4 w-4" />}
      />
      <Separator orientation="vertical" className="mx-1 h-6" />
      <ToolbarButton
        onClick={() => editor.chain().focus().setTextAlign("left").run()}
        disabled={readOnly}
        isActive={editor.isActive({ textAlign: "left" })}
        tooltip="Alinhar à esquerda"
        icon={<AlignLeft className="h-4 w-4" />}
      />
      <ToolbarButton
        onClick={() => editor.chain().focus().setTextAlign("center").run()}
        disabled={readOnly}
        isActive={editor.isActive({ textAlign: "center" })}
        tooltip="Centralizar"
        icon={<AlignCenter className="h-4 w-4" />}
      />
      <ToolbarButton
        onClick={() => editor.chain().focus().setTextAlign("right").run()}
        disabled={readOnly}
        isActive={editor.isActive({ textAlign: "right" })}
        tooltip="Alinhar à direita"
        icon={<AlignRight className="h-4 w-4" />}
      />
      <Separator orientation="vertical" className="mx-1 h-6" />
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleBulletList().run()}
        disabled={readOnly}
        isActive={editor.isActive("bulletList")}
        tooltip="Lista com marcadores"
        icon={<List className="h-4 w-4" />}
      />
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleOrderedList().run()}
        disabled={readOnly}
        isActive={editor.isActive("orderedList")}
        tooltip="Lista numerada"
        icon={<ListOrdered className="h-4 w-4" />}
      />
      <Separator orientation="vertical" className="mx-1 h-6" />
      <ToolbarButton
        onClick={() => editor.chain().focus().undo().run()}
        disabled={readOnly || !editor.can().undo()}
        tooltip="Desfazer (Ctrl+Z)"
        icon={<Undo className="h-4 w-4" />}
      />
      <ToolbarButton
        onClick={() => editor.chain().focus().redo().run()}
        disabled={readOnly || !editor.can().redo()}
        tooltip="Refazer (Ctrl+Y)"
        icon={<Redo className="h-4 w-4" />}
      />
    </div>
  );
}

export type CommunicateEditorProps = {
  modality: string | null | undefined;
  subject: string;
  onSubjectChange: (value: string) => void;
  /** Current body HTML (the page owns it; the editor reports edits). */
  body: string;
  onBodyChange: (html: string) => void;
  /** Bump to push `body` into the editor (template loaded, starter applied). */
  syncNonce: number;
  /** True while the saved template is loading. */
  loading?: boolean;
  /** Everything (subject, chips, starter, toolbar, body) is disabled. */
  readOnly?: boolean;
  onApplyStarter: (starter: { subject: string; body: string }) => void;
};

export default function CommunicateEditor({
  modality,
  subject,
  onSubjectChange,
  body,
  onBodyChange,
  syncNonce,
  loading = false,
  readOnly = false,
  onApplyStarter,
}: CommunicateEditorProps) {
  const subjectRef = useRef<HTMLInputElement>(null);
  const lastFocused = useRef<"subject" | "editor">("editor");
  const pendingCaret = useRef<number | null>(null);
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const onBodyChangeRef = useRef(onBodyChange);
  onBodyChangeRef.current = onBodyChange;
  const [startedBlank, setStartedBlank] = useState(false);
  const [confirmStarter, setConfirmStarter] = useState(false);

  const editor = useEditor({
    extensions: [
      StarterKit,
      UnderlineExt,
      Link.configure({
        openOnClick: false,
        HTMLAttributes: { rel: "noopener noreferrer", target: "_blank" },
      }),
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      TextStyle,
      Color,
    ],
    content: "",
    editorProps: {
      attributes: {
        class: "prose prose-sm max-w-none focus:outline-none min-h-[292px] p-4",
        "aria-label": "Corpo do e-mail",
      },
    },
    onUpdate: ({ editor: ed }: { editor: Editor }) => {
      onBodyChangeRef.current(ed.getHTML());
    },
  });

  useEffect(() => {
    if (!editor) return;
    editor.commands.setContent(bodyRef.current || "<p></p>", {
      emitUpdate: false,
    });
  }, [editor, syncNonce]);

  useEffect(() => {
    editor?.setEditable?.(!readOnly);
  }, [editor, readOnly]);

  useEffect(() => {
    if (pendingCaret.current === null) return;
    const el = subjectRef.current;
    const pos = pendingCaret.current;
    pendingCaret.current = null;
    el?.focus();
    el?.setSelectionRange(pos, pos);
  }, [subject]);

  const insertVariable = (tag: string) => {
    if (lastFocused.current === "subject" && subjectRef.current) {
      const el = subjectRef.current;
      const start = el.selectionStart ?? subject.length;
      const end = el.selectionEnd ?? subject.length;
      pendingCaret.current = start + tag.length;
      onSubjectChange(subject.slice(0, start) + tag + subject.slice(end));
      return;
    }
    editor?.chain().focus().insertContent(tag).run();
  };

  const bodyIsEmpty = body.replace(/\s/g, "") === "" || body.replace(/\s/g, "") === "<p></p>";
  const isEmpty = subject.trim() === "" && bodyIsEmpty;
  const showEmptyState = !loading && !readOnly && isEmpty && !startedBlank;

  const applyStarter = () => {
    onApplyStarter(reminderStarter(modality));
    setConfirmStarter(false);
  };

  const isOnline = modality === "online";

  return (
    <TooltipProvider delayDuration={200}>
      <div className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="communicate-subject">Assunto</Label>
          <Input
            id="communicate-subject"
            ref={subjectRef}
            type="text"
            placeholder="Ex.: Lembrete: {evento} — {data}"
            value={subject}
            maxLength={998}
            disabled={loading || readOnly}
            onFocus={() => {
              lastFocused.current = "subject";
            }}
            onChange={(e) => onSubjectChange(e.target.value)}
          />
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">Mensagem</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading || readOnly}
              onClick={() => (isEmpty ? applyStarter() : setConfirmStarter(true))}
            >
              <Sparkles className="mr-2 h-4 w-4" aria-hidden="true" />
              Usar modelo de lembrete
            </Button>
          </div>

          <div
            className="flex flex-wrap items-center gap-1.5 rounded-md bg-muted/40 p-2"
            role="group"
            aria-label="Variáveis"
          >
            <span className="mr-1 text-xs text-muted-foreground">Inserir:</span>
            {COMMUNICATE_VARIABLES.map((v) => {
              const blocked = v.onlineOnly && !isOnline;
              return (
                <Tooltip key={v.key}>
                  <TooltipTrigger asChild>
                    <span
                      tabIndex={blocked ? 0 : -1}
                      className="inline-flex items-center gap-1"
                    >
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className={cn(
                          "h-7 rounded-full px-2.5 font-mono text-xs",
                          blocked &&
                            "border bg-muted text-muted-foreground disabled:opacity-100",
                        )}
                        aria-label={
                          blocked ? `Inserir ${v.tag} (só online)` : `Inserir ${v.tag}`
                        }
                        disabled={blocked || loading || readOnly}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertVariable(v.tag)}
                      >
                        {v.tag}
                      </Button>
                      {blocked ? (
                        <span className="text-xs text-muted-foreground">(só online)</span>
                      ) : null}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs">
                    {blocked ? (
                      <p>Disponível só em eventos online. Este evento é presencial.</p>
                    ) : (
                      <>
                        <p className="font-medium">{v.label}</p>
                        <p>{v.description}</p>
                        <p className="text-muted-foreground">ex.: {v.example}</p>
                      </>
                    )}
                  </TooltipContent>
                </Tooltip>
              );
            })}
          </div>

          {loading ? (
            <Skeleton className="h-[340px] w-full" />
          ) : showEmptyState ? (
            <div className="flex min-h-[340px] flex-col items-center justify-center gap-3 rounded-md border border-dashed p-6 text-center">
              <p className="text-sm font-medium">Este evento ainda não tem comunicado.</p>
              <p className="max-w-sm text-sm text-muted-foreground">
                Comece pelo modelo de lembrete e ajuste o texto, ou escreva do zero.
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                <Button type="button" onClick={applyStarter}>
                  Usar modelo de lembrete
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setStartedBlank(true);
                    editor?.commands.focus?.();
                  }}
                >
                  Começar do zero
                </Button>
              </div>
            </div>
          ) : (
            <div className="min-h-[340px]">
              <EditorToolbar editor={editor} readOnly={readOnly} />
              <div
                onFocusCapture={() => {
                  lastFocused.current = "editor";
                }}
              >
                <EditorContent
                  editor={editor}
                  className="rounded-b-md border focus-within:ring-2 focus-within:ring-ring"
                />
              </div>
            </div>
          )}
        </div>
      </div>

      <AlertDialog open={confirmStarter} onOpenChange={setConfirmStarter}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Substituir o texto atual?</AlertDialogTitle>
            <AlertDialogDescription>
              O assunto e a mensagem serão trocados pelo modelo de lembrete
              {isOnline ? " para evento online" : " para evento presencial"}. O que você
              escreveu será perdido.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={applyStarter}>Substituir</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
}
