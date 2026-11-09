import React, { useState } from "react";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Table,
  TableHeader,
  TableRow,
  TableHead,
  TableBody,
  TableCell,
} from "@/components/ui/table";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import {
  Mail,
  Send,
  UploadCloud,
  CheckCircle2,
  AlertTriangle,
  Play,
  Pause,
  RotateCcw,
  Eye,
} from "lucide-react";

export function App() {
  const [testEmail, setTestEmail] = useState("");
  const [isTestModalOpen, setIsTestModalOpen] = useState(false);
  const [selectedTemplate, setSelectedTemplate] = useState("interview-invitation");
  const [progress, setProgress] = useState(65);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Header */}
      <header className="border-b bg-white px-8 py-4 shadow-sm">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-blue-600 text-white font-bold">
              ECX
            </div>
            <div>
              <h1 className="text-xl font-bold leading-tight">ECX 7.0 Batch Email Dispatcher</h1>
              <p className="text-xs text-muted-foreground">Chairperson & Lead Broadcast Control</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="border-emerald-500 text-emerald-700 bg-emerald-50">
              Resend Sandbox Active
            </Badge>
            <Badge variant="secondary">Edition: 7.0</Badge>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="container mx-auto max-w-6xl py-8 space-y-8">
        {/* Real-time Telemetry Cards */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Total Ingested</CardDescription>
              <CardTitle className="text-2xl font-bold">450</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-xs text-muted-foreground">Across all tracks (Dev, UI, PM)</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Delivered</CardDescription>
              <CardTitle className="text-2xl font-bold text-emerald-600">292</CardTitle>
            </CardHeader>
            <CardContent className="flex items-center gap-2">
              <Badge variant="success">65% Dispatched</Badge>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Queued / In-Flight</CardDescription>
              <CardTitle className="text-2xl font-bold text-blue-600">156</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-xs text-muted-foreground">BullMQ Throttled: 10/sec</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardDescription>Bounced / Suppressed</CardDescription>
              <CardTitle className="text-2xl font-bold text-amber-600">2</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-xs text-muted-foreground">Auto-suppression active</p>
            </CardContent>
          </Card>
        </div>

        {/* Dispatch Progress Card */}
        <Card className="border-blue-100 bg-white shadow-sm">
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-base font-semibold">Active Broadcast: ECX 7.0 Development Track Acceptance</CardTitle>
                <CardDescription>Sender: ECX Team (noreply@ecx.com.ng)</CardDescription>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="outline" className="gap-1.5">
                  <Pause className="h-4 w-4" /> Pause
                </Button>
                <Button size="sm" variant="destructive" className="gap-1.5">
                  Cancel
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-2">
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>Progress: 292 of 450 sent</span>
              <span>{progress}%</span>
            </div>
            <Progress value={progress} />
          </CardContent>
        </Card>

        {/* Main Tabs Workspace */}
        <Tabs defaultValue="campaign" className="w-full">
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="campaign">New Campaign & Ingestion</TabsTrigger>
            <TabsTrigger value="preview">Live Template Preview</TabsTrigger>
            <TabsTrigger value="recipients">Recipient Audience Log</TabsTrigger>
          </TabsList>

          {/* Tab 1: New Campaign & Ingestion */}
          <TabsContent value="campaign" className="space-y-4 pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Campaign Configuration & File Upload</CardTitle>
                <CardDescription>
                  Upload your applicants spreadsheet, select a verified template, and verify before dispatching.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="campaign-title">Campaign Title</Label>
                    <Input id="campaign-title" placeholder="e.g. ECX 7.0 Interview Invitations Batch 1" />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="subject-line">Subject Line</Label>
                    <Input id="subject-line" placeholder="Invitation to Interview: ECX 7.0 {{track}} Track" />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label>Email Template</Label>
                  <Select value={selectedTemplate} onValueChange={setSelectedTemplate}>
                    <SelectTrigger>
                      <SelectValue placeholder="Choose a template" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="interview-invitation">Interview Invitation (Personalized)</SelectItem>
                      <SelectItem value="application-receipt">Application Acknowledgment</SelectItem>
                      <SelectItem value="admission-offer">Admission / Acceptance Letter</SelectItem>
                      <SelectItem value="rejection-encouragement">Decline / Community Encouragement</SelectItem>
                      <SelectItem value="general-announcement">General Broadcast Announcement</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {/* Drag and Drop Box */}
                <div className="border-2 border-dashed rounded-lg p-8 text-center flex flex-col items-center justify-center hover:bg-slate-50/50 cursor-pointer transition">
                  <UploadCloud className="h-10 w-10 text-muted-foreground mb-2" />
                  <p className="text-sm font-medium">Click to upload or drag and drop candidate file</p>
                  <p className="text-xs text-muted-foreground mt-1">Accepts .csv, .xlsx, or .xls (up to 10,000 rows)</p>
                </div>
              </CardContent>
              <CardFooter className="flex justify-between border-t p-6">
                <Dialog open={isTestModalOpen} onOpenChange={setIsTestModalOpen}>
                  <DialogTrigger asChild>
                    <Button variant="outline" className="gap-2">
                      <Eye className="h-4 w-4" /> Send Test Verification
                    </Button>
                  </DialogTrigger>
                  <DialogContent>
                    <DialogHeader>
                      <DialogTitle>Send Pre-Flight Test Email</DialogTitle>
                      <DialogDescription>
                        Sends a test copy with sample candidate data to your personal inbox to verify styling and layout.
                      </DialogDescription>
                    </DialogHeader>
                    <div className="py-4 space-y-2">
                      <Label htmlFor="test-email">Recipient Email Address</Label>
                      <Input
                        id="test-email"
                        placeholder="eyitayo@ecx.com.ng"
                        value={testEmail}
                        onChange={(e) => setTestEmail(e.target.value)}
                      />
                    </div>
                    <DialogFooter>
                      <Button onClick={() => setIsTestModalOpen(false)}>Send Test Email</Button>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>

                <Button className="gap-2 bg-blue-600 hover:bg-blue-700">
                  <Send className="h-4 w-4" /> Launch Batch Broadcast
                </Button>
              </CardFooter>
            </Card>
          </TabsContent>

          {/* Tab 2: Live Template Preview */}
          <TabsContent value="preview" className="pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Template Live Preview</CardTitle>
                <CardDescription>
                  Rendering with sample context from candidate #1 in your dataset.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="border rounded-md p-6 bg-white space-y-4 shadow-inner max-w-2xl mx-auto">
                  <div className="border-b pb-4">
                    <p className="text-xs text-muted-foreground">From: ECX 7.0 Team &lt;noreply@ecx.com.ng&gt;</p>
                    <p className="text-xs text-muted-foreground">To: semilore@ecx.com.ng</p>
                    <p className="text-sm font-bold mt-1">Subject: Invitation to Interview: ECX 7.0 Backend Track</p>
                  </div>
                  <div className="space-y-3 text-sm leading-relaxed text-slate-800">
                    <p>Dear Semilore Omotade,</p>
                    <p>
                      Thank you for applying to the <strong>ECX 7.0 Backend Development Track</strong>. Following your application review, we are pleased to invite you for a virtual interview session.
                    </p>
                    <div className="bg-slate-50 border rounded p-4 space-y-1">
                      <p className="text-xs font-semibold text-slate-500 uppercase">Interview Schedule</p>
                      <p><strong>Date & Time:</strong> 23 Oct 2026, 10:00 am WAT</p>
                      <p><strong>Meet Link:</strong> <a href="#" className="text-blue-600 underline">meet.google.com/ygp-dfhe-rfd</a></p>
                    </div>
                    <p>Please join on time with your camera and microphone enabled.</p>
                    <p className="text-xs text-slate-500 pt-4 border-t">
                      ECX 7.0 Team &bull; University of Lagos &bull; <a href="#" className="underline">Unsubscribe</a>
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* Tab 3: Recipient Audience Log */}
          <TabsContent value="recipients" className="pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Audience & Delivery Logs</CardTitle>
                <CardDescription>Individual recipient tracking and delivery status</CardDescription>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Candidate</TableHead>
                      <TableHead>Email</TableHead>
                      <TableHead>Track</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Delivery Timestamp</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    <TableRow>
                      <TableCell className="font-medium">Semilore Omotade</TableCell>
                      <TableCell>semilore@ecx.com.ng</TableCell>
                      <TableCell>Backend</TableCell>
                      <TableCell><Badge variant="success">DELIVERED</Badge></TableCell>
                      <TableCell>Nov 9, 2026, 12:45 PM</TableCell>
                    </TableRow>
                    <TableRow>
                      <TableCell className="font-medium">Yasir Oyebo</TableCell>
                      <TableCell>yasir@ecx.com.ng</TableCell>
                      <TableCell>LMS / Fullstack</TableCell>
                      <TableCell><Badge variant="success">DELIVERED</Badge></TableCell>
                      <TableCell>Nov 9, 2026, 12:45 PM</TableCell>
                    </TableRow>
                    <TableRow>
                      <TableCell className="font-medium">Divine Owai</TableCell>
                      <TableCell>divine@ecx.com.ng</TableCell>
                      <TableCell>Distributed Systems</TableCell>
                      <TableCell><Badge variant="secondary">QUEUED</Badge></TableCell>
                      <TableCell>In BullMQ Queue</TableCell>
                    </TableRow>
                    <TableRow>
                      <TableCell className="font-medium">Invalid User</TableCell>
                      <TableCell>bounce-test@invalid.xyz</TableCell>
                      <TableCell>Mobile</TableCell>
                      <TableCell><Badge variant="destructive">BOUNCED</Badge></TableCell>
                      <TableCell>Suppressed (550 Mailbox Not Found)</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </main>
    </div>
  );
}

export default App;
