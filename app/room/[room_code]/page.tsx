import CallRoom from "./call-room";

export default async function RoomPage({
  params,
}: {
  params: Promise<{ room_code: string }>;
}) {
  const { room_code } = await params;
  return <CallRoom roomCode={room_code} />;
}
